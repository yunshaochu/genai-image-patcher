# -*- coding: utf-8 -*-
"""
BananaChange 统一后端服务
========================

一个端口整合漫画处理所需的 Python 能力：

  GET  /health   健康检查（检测模型状态）
  POST /detect   RT-DETR 文本/气泡检测 + comic-text-detector 文字像素掩码
                 （每个文本框挂 base64 PNG 掩码；框内无掩码像素的按误检丢弃）
  POST /erase    区域文字擦除（flood fill 洞检测 + OpenCV inpaint，
                 可选携带 text_mask 与洞检测取并集）
  GET  /fonts    编辑器可用字体列表（含是否已缓存到本地）
  GET  /fonts/<id>  字体文件：首次请求时从上游下载并缓存到 server/fonts/

后续扩展：自动翻译、嵌字排版也加在本服务内。

启动：python app.py   （默认监听 0.0.0.0:5001）
"""
import base64
import io
import json
import os
import sys
import threading
import time
import urllib.request

import cv2
import numpy as np
from flask import Flask, Response, jsonify, request, send_file
from flask_cors import CORS

import comic_text_seg
import flux_erase
import lama_erase
from erase import (erase_bubble_roi, erase_free_roi_floodfill,
                   measure_ink_color, assess_roi_complexity, detect_text_mask)
from inference_rtdetr import CLASS_NAMES, ComicDetector


class NumpyEncoder(json.JSONEncoder):
    """Numpy 类型 JSON 编码器"""
    def default(self, obj):
        if isinstance(obj, np.integer):
            return int(obj)
        elif isinstance(obj, np.floating):
            return float(obj)
        elif isinstance(obj, np.ndarray):
            return obj.tolist()
        return super().default(obj)


app = Flask(__name__)
# expose_headers：/erase 把实测取色的结果放在响应头里（body 必须保持
# image/png 二进制），跨域时浏览器默认读不到非简单响应头，必须在 CORS 里显式
# 暴露，否则前端 resp.headers.get('X-Text-Color') 永远是 null。
CORS(app, resources={r"/*": {"origins": "*"}}, expose_headers=[
    'X-Text-Color', 'X-Bg-Color', 'X-Text-Ratio',
])
app.config['MAX_CONTENT_LENGTH'] = 16 * 1024 * 1024  # 16MB

ALLOWED_EXTENSIONS = {'png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'}

# 全局模型实例（懒加载，首次 /detect 时载入）
detector = None
# 模型加载锁：防止并发请求同时进入加载流程，导致重复加载
_model_lock = threading.Lock()

import torch
model_config = {
    'model_name': 'ogkalu/comic-text-and-bubble-detector',
    'device': 'cuda' if torch.cuda.is_available() else 'cpu',
    'conf_threshold': 0.5,
    'classes': CLASS_NAMES,
}


def init_model():
    """
    初始化检测模型（线程安全，保证只加载一次）。

    双重检查 + 锁：并发请求不会重复加载模型；加载失败时不缓存实例，
    后续请求会自动重试。
    """
    global detector
    if detector is not None:
        return detector
    with _model_lock:
        # 拿到锁后再检查一次：可能已被其他线程加载完成
        if detector is None:
            print(f"Loading RT-DETR model: {model_config['model_name']}")
            print(f"Device: {model_config['device']}")
            detector = ComicDetector(
                model_name=model_config['model_name'],
                device=model_config['device'],
                conf_threshold=model_config['conf_threshold']
            )
            print("Model loaded successfully!")
    return detector


def allowed_file(filename):
    return '.' in filename and filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS


# ── comic-text-detector 文字掩码（/detect 的增强项） ─────────────

# 检测框与掩码取交集时外扩的像素数：贴框边缘的字不外扩会被切掉，
# 导致整框被误判成"掩码为空 → 误检"丢弃
_MASK_BOX_PAD = 4
_MASK_TEXT_CLASSES = ('text_bubble', 'text_free')
# 掩码连通域的最小像素数（低于此视为 CTD 幻觉噪点）。现在只服务嵌套仲裁：
# 「外层框里几乎没剩下独占掩码（< 这个数）→ 外层是冗余的分组框，删外层」。
_MASK_MIN_BLOB_AREA = 50


def _resolve_nested_text_boxes(detections, mask):
    """文本框嵌套仲裁：用 CTD 掩码证据决定留外层还是留内层。

    ogkalu 会输出嵌套的文本框，两类场景的诉求相反：
    - 冗余分组（近重复双框；两颗近邻气泡被第三个大框一起罩住）：内层框已
      覆盖全部文字，外层是多余的 —— 该删外层（用户的历史痛点，前端
      dropEnclosingBoxes 的既有语义）
    - 碎片内层（整段大框 ⊃ 单行小框，02.webp 实测）：内层只盖住一小部分
      文字，删外层会让其余行没有框 —— 该删内层

    判据：外层框的「独占掩码」= 外层框内、但不在任何内层框矩形里的掩码
    像素。独占占比高 → 外层是唯一完整的文字区域，删内层；几乎为零 → 外层
    冗余，删外层。无掩码时本函数不会被调用（前端规则照旧）。

    只仲裁 text_bubble/text_free 之间的嵌套；bubble⊃text 仍交给前端
    dropEnclosingBoxes（删冗余 bubble 的既有语义不变）。
    """
    def area(b):
        return (b[2] - b[0]) * (b[3] - b[1])

    def contains(outer, inner):
        tol_x = max(2, (outer[2] - outer[0]) * 0.02)
        tol_y = max(2, (outer[3] - outer[1]) * 0.02)
        return (inner[0] >= outer[0] - tol_x and inner[1] >= outer[1] - tol_y
                and inner[2] <= outer[2] + tol_x
                and inner[3] <= outer[3] + tol_y)

    def rect_bool(b):
        r = np.zeros_like(mask)
        x1, y1 = max(0, b[0]), max(0, b[1])
        x2, y2 = min(mask.shape[1], b[2]), min(mask.shape[0], b[3])
        if x2 > x1 and y2 > y1:
            r[y1:y2, x1:x2] = True
        return r

    text = [d for d in detections if d.class_name in _MASK_TEXT_CLASSES]
    drop_ids = set()
    for outer in sorted(text, key=lambda d: -area(d.bbox)):
        if id(outer) in drop_ids or area(outer.bbox) <= 0:
            continue
        inners = [d for d in text
                  if d is not outer and id(d) not in drop_ids
                  and 0 < area(d.bbox) < area(outer.bbox)
                  and contains(outer.bbox, d.bbox)]
        if not inners:
            continue
        outer_m = mask & rect_bool(outer.bbox)
        inner_union = np.zeros_like(mask)
        for inner in inners:
            inner_union |= rect_bool(inner.bbox)
        exclusive = outer_m & ~inner_union
        # 独占掩码几乎为零 → 外层冗余，删外层（内层已覆盖全部文字）；
        # 否则外层是唯一完整的文字区域，内层是碎片，删内层
        if exclusive.sum() < max(_MASK_MIN_BLOB_AREA, 0.2 * outer_m.sum()):
            drop_ids.add(id(outer))
        else:
            drop_ids.update(id(d) for d in inners)
    if drop_ids:
        detections[:] = [d for d in detections
                         if d.class_name not in _MASK_TEXT_CLASSES
                         or id(d) not in drop_ids]
    return len(drop_ids)


def attach_text_masks(img, detections):
    """
    给每个文本检测结果挂上 comic-text-detector 的像素级文字掩码。

    流程：CTD 对整页跑一次 → 每个框取 `掩码 ∩ 框(外扩4px)` → base64 PNG 挂到
    检测项上；框内一个掩码像素都没有 → 与模型分割结果互相矛盾，大概率是
    RT-DETR 误检，直接丢弃。

    **只做过滤，不做补框**：不落在任何文本框内的掩码连通域一律忽略。历史上这里
    还会「孤儿掩码补框」（按掩码形状给 ogkalu 漏检的文字补一个检测框），但实际用
    下来弊大于利 —— 补出来的是 CTD 的掩码块而不是语义框，网点 / 线条 / 签名都被
    切成小框，而且它们没有检测器分数（曾写死 1.0），前端的「置信度过滤」根本筛不
    掉。要更细的文字掩码请用「文字掩码精准擦除」（擦除时并进洞检测），不要指望它
    变成可以编辑的文本框。

    CTD 不可用（模型未下载完/加载失败/推理异常）时静默降级：原样返回检测框，
    text_mask_available=False，前端擦除走后端启发式，功能不受影响。
    """
    info = {'available': False}
    t0 = time.time()
    try:
        mask = comic_text_seg.detect_text_mask(img)
    except Exception as e:
        print(f'[text-seg] detect_text_mask failed: {type(e).__name__}: {e}')
        info['error'] = f'{type(e).__name__}: {e}'
        return info

    # 先仲裁文本框嵌套（详见 _resolve_nested_text_boxes），再做掩码认领
    info['nested_dropped'] = _resolve_nested_text_boxes(detections, mask)

    kept = []
    dropped = 0
    h, w = img.shape[:2]
    for det in detections:
        if det.class_name not in _MASK_TEXT_CLASSES:
            kept.append(det)
            continue
        x1, y1, x2, y2 = det.bbox
        ex1, ey1 = max(0, x1 - _MASK_BOX_PAD), max(0, y1 - _MASK_BOX_PAD)
        ex2, ey2 = min(w, x2 + _MASK_BOX_PAD), min(h, y2 + _MASK_BOX_PAD)
        sub = mask[ey1:ey2, ex1:ex2]
        if not sub.any():
            dropped += 1
            continue
        ok, buf = cv2.imencode('.png', sub.astype(np.uint8) * 255)
        if not ok:
            kept.append(det)
            continue
        det.text_mask = base64.b64encode(buf.tobytes()).decode('ascii')
        det.mask_origin = [int(ex1), int(ey1)]
        det.mask_size = [int(sub.shape[1]), int(sub.shape[0])]
        # 整页 CTD 已经跑过：直接用这段掩码 + 原图 ROI 把墨色量好带回去，
        # 前端就不必为了取色再单独打一次 /erase。
        measured = measure_ink_color(img[ey1:ey2, ex1:ex2], sub)
        det.ink_color = measured[0] if measured is not None else None
        kept.append(det)

    info.update({
        'available': True,
        'dropped_empty_mask': dropped,
        'elapsed_ms': round((time.time() - t0) * 1000, 1),
    })
    detections[:] = kept
    return info


def decode_base64_image(image_data):
    """解码base64图像"""
    if image_data.startswith('data:image'):
        image_data = image_data.split(',')[1]
    img_data = base64.b64decode(image_data)
    nparr = np.frombuffer(img_data, np.uint8)
    return cv2.imdecode(nparr, cv2.IMREAD_COLOR)


def read_request_image():
    """从请求中读取图片：multipart 文件 或 JSON base64。失败返回 None。"""
    if 'image' in request.files:
        file = request.files['image']
        if file.filename == '' or not allowed_file(file.filename):
            return None
        nparr = np.frombuffer(file.read(), np.uint8)
        return cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if request.is_json:
        data = request.get_json()
        if 'image' in data:
            return decode_base64_image(data['image'])
    return None


def json_error(msg, status=400):
    return Response(json.dumps({'success': False, 'error': msg}, ensure_ascii=False),
                    status=status, mimetype='application/json')


# ── 编辑器字体（下载 → 本地缓存 → 前端按需取用） ──────────────
#
# 前端每换一次字体就自己去国外 CDN 下载很麻烦（慢且容易失败），所以这里做一层
# “字体代理”：第一次请求时从上游下载并落盘到 server/fonts/，之后所有请求直接
# 由本服务返回；前端浏览器还会再缓存一层（Cache-Control），所以正常使用下来只
# 有第一次会真的产生网络下载。

FONT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fonts')

# 每个字体给出多个上游镜像，按顺序尝试（jsDelivr 走 Cloudflare，国内外基本可达；
# GitHub raw 作为备份）。
FONT_LIBRARY = {
    'zcool-kuaile': {
        'name': '站酷快乐体',
        'name_en': 'ZCOOL KuaiLe',
        'family': 'ZCOOL KuaiLe',
        'filename': 'ZCOOLKuaiLe-Regular.ttf',
        'urls': [
            'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/zcoolkuaile/ZCOOLKuaiLe-Regular.ttf',
            'https://fastly.jsdelivr.net/gh/google/fonts@main/ofl/zcoolkuaile/ZCOOLKuaiLe-Regular.ttf',
            'https://raw.githubusercontent.com/google/fonts/main/ofl/zcoolkuaile/ZCOOLKuaiLe-Regular.ttf',
        ],
    },
    'mashanzheng': {
        'name': '马善政毛笔楷书',
        'name_en': 'Ma Shan Zheng',
        'family': 'Ma Shan Zheng',
        'filename': 'MaShanZheng-Regular.ttf',
        'urls': [
            'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/mashanzheng/MaShanZheng-Regular.ttf',
            'https://fastly.jsdelivr.net/gh/google/fonts@main/ofl/mashanzheng/MaShanZheng-Regular.ttf',
            'https://raw.githubusercontent.com/google/fonts/main/ofl/mashanzheng/MaShanZheng-Regular.ttf',
        ],
    },
}

# TTF / OTF / TTC / WOFF 的文件头，用来识别下载到的是不是真字体（镜像偶尔会回
# 一个 HTML 错误页，长度检查挡不住）。
_FONT_MAGIC = (b'\x00\x01\x00\x00', b'OTTO', b'true', b'ttcf', b'wOFF')

_font_locks = {}
_font_locks_guard = threading.Lock()


def _font_lock(font_id):
    with _font_locks_guard:
        if font_id not in _font_locks:
            _font_locks[font_id] = threading.Lock()
        return _font_locks[font_id]


def _font_path(font_id):
    return os.path.join(FONT_DIR, FONT_LIBRARY[font_id]['filename'])


def ensure_font_file(font_id):
    """
    保证字体已缓存到本地，返回文件路径；失败抛异常。

    双重检查 + 每字体一把锁：并发请求不会重复下载同一个字体。
    """
    path = _font_path(font_id)
    if os.path.exists(path) and os.path.getsize(path) > 4096:
        return path

    with _font_lock(font_id):
        if os.path.exists(path) and os.path.getsize(path) > 4096:
            return path

        os.makedirs(FONT_DIR, exist_ok=True)
        last_err = None
        for url in FONT_LIBRARY[font_id]['urls']:
            try:
                print(f"[font] downloading {font_id} <- {url}")
                req = urllib.request.Request(
                    url, headers={'User-Agent': 'BananaChange/1.0 (+font cache)'})
                with urllib.request.urlopen(req, timeout=60) as resp:
                    data = resp.read()
                if len(data) < 4096 or data[:4] not in _FONT_MAGIC:
                    raise ValueError(f'not a font file ({len(data)} bytes)')
                tmp = path + '.part'
                with open(tmp, 'wb') as f:
                    f.write(data)
                os.replace(tmp, path)
                print(f"[font] cached {font_id} -> {path} ({len(data)} bytes)")
                return path
            except Exception as e:
                last_err = e
                print(f"[font] mirror failed ({type(e).__name__}: {e}): {url}")
        raise RuntimeError(f'font download failed for {font_id}: {last_err}')


# ── /health ─────────────────────────────────────────────────

@app.route('/health', methods=['GET'])
def health():
    return jsonify({
        'status': 'ok',
        'device': model_config['device'],
        'model': model_config['model_name'],
        'model_loaded': detector is not None,
        'text_seg': comic_text_seg.status(),
        'flux': flux_erase.status(),
        'lama': lama_erase.status(),
        'endpoints': ['/detect', '/erase', '/fonts', '/fonts/<id>'],
    })


# ── /fonts ──────────────────────────────────────────────────

@app.route('/fonts', methods=['GET'])
def list_fonts():
    """
    编辑器可用字体列表。

    返回：{success, fonts:[{id, name, name_en, family, cached, size, url}]}
    `cached=false` 表示该字体还没下过，前端第一次取用时后端会去下载。
    """
    fonts = []
    for font_id, meta in FONT_LIBRARY.items():
        path = _font_path(font_id)
        cached = os.path.exists(path) and os.path.getsize(path) > 4096
        fonts.append({
            'id': font_id,
            'name': meta['name'],
            'name_en': meta['name_en'],
            'family': meta['family'],
            'cached': cached,
            'size': os.path.getsize(path) if cached else None,
            'url': f'/fonts/{font_id}',
        })
    return jsonify({'success': True, 'fonts': fonts})


@app.route('/fonts/<font_id>', methods=['GET'])
def get_font(font_id):
    """
    返回字体文件本体（ttf）。首次请求时从上游下载并缓存，之后直接读本地文件。

    响应带 Cache-Control: public, max-age=604800，浏览器端也会缓存一份，
    所以正常情况下只有第一次会真正等待下载。
    """
    if font_id not in FONT_LIBRARY:
        return json_error(f'unknown font: {font_id}', 404)
    try:
        path = ensure_font_file(font_id)
    except Exception as e:
        import traceback
        traceback.print_exc()
        return json_error(f'{type(e).__name__}: {e}', 502)

    resp = send_file(path, mimetype='font/ttf', conditional=True)
    resp.headers['Cache-Control'] = 'public, max-age=604800'
    return resp


# ── /detect ─────────────────────────────────────────────────

@app.route('/detect', methods=['POST'])
def detect():
    """
    检测图片中的文本和气泡。

    输入：multipart/form-data 上传图片文件，或 JSON base64。
    参数：conf_threshold (默认0.5)、filter_classes（逗号分隔，可选）、
          with_masks（默认 true：挂 comic-text-detector 文字像素掩码并过滤误检）
    返回：{success, image_size, text_mask_info, detections:[...]}
          每个文本检测项可能带 text_mask（base64 PNG，0/255 灰度）、
          mask_origin（掩码裁剪区左上角在原图的坐标）和 ink_color（用这段
          掩码从原图量出的原文墨色 '#rrggbb'，量不准时不出现）。
          CTD 不可用时 text_mask_info.available=false，检测框原样返回。
    """
    try:
        det = init_model()

        conf_threshold = model_config['conf_threshold']
        filter_classes = None
        with_masks = True

        if request.is_json:
            data = request.get_json()
            conf_threshold = data.get('conf_threshold', conf_threshold)
            filter_classes = data.get('filter_classes')
            with_masks = bool(data.get('with_masks', True))
        elif request.form:
            conf_threshold = float(request.form.get('conf_threshold', conf_threshold))
            with_masks = request.form.get('with_masks', 'true').lower() \
                not in ('false', '0', 'no')
            filter_classes_str = request.form.get('filter_classes')
            if filter_classes_str:
                filter_classes = [c.strip() for c in filter_classes_str.split(',')]

        img = read_request_image()
        if img is None:
            return json_error('Failed to decode image (or no image provided)')

        detections = det.detect(img, conf_threshold=conf_threshold,
                                filter_classes=filter_classes)

        # 挂 CTD 文字掩码 + 误检过滤（模型没就绪/失败时降级为纯检测框）
        text_mask_info = {'available': False, 'skipped': not with_masks}
        if with_masks and any(d.class_name in _MASK_TEXT_CLASSES
                              for d in detections):
            text_mask_info = attach_text_masks(img, detections)

        class_counts = {'bubble': 0, 'text_bubble': 0, 'text_free': 0}
        for d in detections:
            if d.class_name in class_counts:
                class_counts[d.class_name] += 1

        result = {
            'success': True,
            'image_size': {'height': int(img.shape[0]), 'width': int(img.shape[1])},
            'conf_threshold': conf_threshold,
            'filter_classes': filter_classes,
            'text_mask_info': text_mask_info,
            'total_detections': len(detections),
            'class_counts': class_counts,
            'detections': [d.to_dict() for d in detections],
        }
        return Response(json.dumps(result, ensure_ascii=False, cls=NumpyEncoder),
                        mimetype='application/json')

    except Exception as e:
        import traceback
        traceback.print_exc()
        return json_error(f'{type(e).__name__}: {e}', 500)


# ── /erase ──────────────────────────────────────────────────

@app.route('/erase', methods=['POST'])
def erase():
    """
    擦除单个区域裁剪图中的文字（编辑器按区域裁剪后上传）。

    输入（multipart/form-data）：
      - image: 区域裁剪图（必填）
      - kind:  bubble(默认，气泡内文字) | free(印在画面上的文字 text_free)
      - dilate: 文字掩码膨胀核半径，默认 3
      - inpaint_radius: inpaint 修复半径，默认 6
      - mask: 可选，/detect 返回的 text_mask（base64 PNG）。形状必须与上传的
        裁剪图一致（前端用同一坐标裁图和掩码）。后端把它与洞检测结果取并集：
        洞检测保细微处（省略号、小注音），掩码保彩色字/极性难例
      - ink_mask: 可选，**只用于取色**的同一份掩码（形状同上），绝不参与擦除
      - full_box: 可选，声明 mask 是 FLUX「整块擦除」用的整格掩码（前端把框 bbox
        整块涂白）。它只圈「擦哪儿」，不当取色域 —— 整格里大半是底色，量出来的
        墨色就是底色。取色只认 ink_mask；没带就量不到墨色
      - no_mask: 可选，仅 engine=flux。「整页擦除」：不传掩码，整张输入都交给模型
        重画（见 flux_erase.erase_roi），不跑泛洪洞检测、不量墨色
      - want_ink: 可选，希望顺带返回实测墨色（有掩码时才有得量）
      - measure_only: 可选，显式声明「这次只为取色」。**只有带它时**后端才会在
        没有掩码的情况下自己跑 comic-text-detector（2.4s/次），普通擦除请求永远
        不会触发逐 ROI 推理
      - dry_run: 可选，只要判据不要画面。返回 JSON（verdict / reasons / 原始度量）
        而不是 PNG —— 前端用它决定这一格擦除嵌字还是冻结，见 erase.py
      - engine: local(默认，本地 flood fill + inpaint) | flux(FLUX.2 klein 4B，
        见 docs/擦除模型选型调查.md）| lama(big-lama，CPU 可跑）。flux / lama 都在
        本进程内跑，掩码仍由本地那套给出
      - allow_cpu: 仅 engine=flux 时生效。没有 CUDA 时后端默认直接 503；带上它
        才允许落到 CPU（实测 236s/框），前端同时会把这一路的超时放到 10 分钟
      - flux_steps / flux_dilate: 仅 engine=flux 时生效，默认 4 / 17
      - flux_canvas: 仅 engine=flux 时生效，默认 512。FLUX 画布边长（256~2048，
        按 16 取整）：越大越清晰、越慢、越吃显存
      - lama_dilate: 仅 engine=lama 时生效，默认 7。掩码膨胀核直径（约向四周扩
        3px，盖住抗锯齿边）

    返回：image/png 二进制（与原图同尺寸）；失败返回 JSON {success:false,error}

    顺带取色（不额外花时间：取色掩码本来就在手上）——擦除时量到的原文墨色 / 底色
    放在响应头里（没有文字时这些头不出现）：
      - X-Text-Color: '#rrggbb' 原文墨色（嵌字可直接沿用）
      - X-Bg-Color:   '#rrggbb' 文字所在底色
      - X-Text-Ratio: 0~1 文字像素占 ROI 的比例（过低说明样本不可靠）
    """
    try:
        kind = request.form.get('kind', 'bubble')
        dilate = int(request.form.get('dilate', 3))
        inpaint_radius = int(request.form.get('inpaint_radius', 6))

        img = read_request_image()
        if img is None:
            return json_error('Failed to decode image (or no image provided)')
        if img.shape[0] < 4 or img.shape[1] < 4:
            return json_error('Image too small')

        # 可选的外部文字掩码（comic-text-detector）：与洞检测结果取并集。
        # 只有「文字掩码精准擦除」开着时前端才会发这个字段。
        text_mask = None
        mask_b64 = request.form.get('mask')
        if mask_b64:
            try:
                mbuf = np.frombuffer(base64.b64decode(mask_b64), np.uint8)
                m = cv2.imdecode(mbuf, cv2.IMREAD_GRAYSCALE)
                if m is None:
                    return json_error('mask is not a valid PNG image')
                if m.shape != img.shape[:2]:
                    return json_error(
                        f'mask shape {m.shape} != image shape {img.shape[:2]}')
                if m.any():
                    text_mask = m > 127
            except Exception as e:
                return json_error(f'invalid mask: {type(e).__name__}: {e}')

        # dry_run：只要判据，不要画面。跑的是与真正擦除同一套底色泛洪 + 洞检测，
        # 只是不 inpaint（inpaint 是这里最贵的一步）。前端拿它决定这一格是
        # 「擦除 + 嵌字」还是「冻结等 AI 重绘」，所以判据必须与擦除同源 ——
        # 见 erase.assess_roi_complexity。
        dry_run = request.form.get('dry_run') in ('1', 'true', 'yes')
        if dry_run:
            assessment = assess_roi_complexity(img, kind, text_mask=text_mask)
            return jsonify({'success': True, **assessment})

        # 取色专用掩码：关闭「文字掩码精准擦除」时擦除不能用它，但自动取色
        # 仍需要模型轮廓圈笔画（前端把同一份掩码发到 ink_mask）。解析失败就
        # 当没有 —— 取色是增强功能，不能把擦除绊倒。
        ink_mask = None
        ink_b64 = request.form.get('ink_mask')
        if ink_b64:
            try:
                ibuf = np.frombuffer(base64.b64decode(ink_b64), np.uint8)
                im = cv2.imdecode(ibuf, cv2.IMREAD_GRAYSCALE)
                if im is not None and im.shape == img.shape[:2] and im.any():
                    ink_mask = im > 127
            except Exception as e:
                print(f'[erase] invalid ink_mask ignored: '
                      f'{type(e).__name__}: {e}')

        # 自动取色：连取色掩码都没有（旧会话的框 / 手画的框）时，后端可以自己
        # 对这段 ROI 跑一次 comic-text-detector 补一份。**结果只用于取色**，绝
        # 不并进擦除掩码。
        #
        # 只对显式的 `measure_only` 请求做（前端只有「后台补色」那一路会发）：
        # CTD 是 1024x1024 的 ONNX 前向，实测 2.4s/次，而且与 ROI 大小无关。
        # 普通擦除请求也带 want_ink（合成器第一帧就想把墨色一起拿回来），若在这里
        # 补推理，每次擦除都会凭空多 2.4s —— 取色是增强功能，绝不能拖慢擦除。
        want_ink = request.form.get('want_ink') in ('1', 'true', 'yes')
        measure_only = request.form.get('measure_only') in ('1', 'true', 'yes')
        if ink_mask is None and want_ink and measure_only:
            try:
                ink_mask = comic_text_seg.detect_text_mask(img)
            except Exception as e:
                print(f'[text-seg] per-ROI ink mask failed: '
                      f'{type(e).__name__}: {e}')
                ink_mask = None

        engine = request.form.get('engine', 'local')

        # FLUX 画布档位（见 flux_erase.erase_roi）：前端发 flux_canvas，默认 512。
        # 越大越清晰、越慢、越吃显存；后端会夹到 256~2048 并按 16 的倍数取整。
        try:
            flux_canvas = int(request.form.get('flux_canvas', 512) or 512)
        except ValueError:
            flux_canvas = 512

        # 整块擦除（FLUX 那一路恒定如此）：前端发来的 mask 是整格白，
        # 只能圈「擦哪儿」，绝不能当取色域 —— 整格里大半是底色，量出来的「墨色」
        # 就是底色（白底黑字会量出白字，嵌上去直接看不见）。取色只认 ink_mask
        # （CTD 模型掩码）；没带就塞一张全零掩码，让本地 / FLUX 两处取色逻辑都
        # 量不到东西（measure_ink_color 遇空掩码返回 None）。
        if request.form.get('full_box') in ('1', 'true', 'yes') and ink_mask is None:
            ink_mask = np.zeros(img.shape[:2], bool)

        if engine == 'flux':
            # 没有 CUDA 默认直接拒绝：CPU 上实测 236s/框（4 步 × 56.6s/步），远超
            # 前端默认的 180s 超时 —— 闷头算完用户只会看到"这一格没擦"，看不出原因。
            # 愿意等的人显式带 allow_cpu=1（前端「无 CUDA 时仍用 CPU 跑」开关，
            # 同时把这一路的超时放到 10 分钟）。
            if not flux_erase.cuda_available():
                if request.form.get('allow_cpu') not in ('1', 'true', 'yes'):
                    return json_error(
                        'FLUX 擦除需要 NVIDIA CUDA 显卡：当前后端没有可用的 CUDA 设备，'
                        'FLUX 只能跑在 CPU 上（实测约 4 分钟/框）。请改用「本地」擦除引擎，'
                        '或勾选「无 CUDA 时仍用 CPU 跑」后重试。',
                        503)
                print('[flux] 无 CUDA：按 allow_cpu=1 落到 CPU（约 4 分钟/框，'
                      '峰值约 4.3GB 内存）')
            # FLUX.2 klein 4B（见 docs/擦除模型选型调查.md）：网点泡底 / 低对比
            # 文字 / 渐变背景这三类本地擦除擦不干净的框交给它。掩码仍由本地那套
            # 泛洪 + 洞检测给出（或直接用 CTD 模型掩码），FLUX 只负责"把掩码里
            # 的内容重画成周围的样子"，所以两者的"擦哪儿"定义完全一致。
            try:
                if request.form.get('no_mask') in ('1', 'true', 'yes'):
                    # 「整页擦除」：不传掩码，整张输入都交给模型重画（见
                    # flux_erase.erase_roi）。跳过 detect_text_mask（整页泛洪很慢，
                    # 而且洞检测的结果也不是全白）与取色（没有文字掩码可量）。
                    out, elapsed = flux_erase.erase_roi(
                        img, None,
                        steps=int(request.form.get('flux_steps', 4)),
                        dilate=int(request.form.get('flux_dilate', 17)),
                        canvas=flux_canvas)
                    print(f'[flux] erased page (no mask) '
                          f'{img.shape[1]}x{img.shape[0]} @canvas{flux_canvas} '
                          f'in {elapsed:.0f}ms')
                    stats = None
                else:
                    full_box = request.form.get('full_box') in ('1', 'true', 'yes')
                    # 整块掩码（逐框 FLUX 恒定如此；「整页只擦框内」也走这一档）：
                    # 前端发来的掩码就是「擦哪儿」的最终答案，直接用，不再与泛洪
                    # 洞检测取并集 —— 并集只会把框外的字也拉进来（整页时还会白跑
                    # 一次整页泛洪）。非整块掩码照旧走洞检测兜底（CTD 漏掉的省略号 /
                    # 小注音靠它补，见 erase.detect_text_mask 的注释）。
                    if full_box and text_mask is not None:
                        m = text_mask
                    else:
                        m = detect_text_mask(img, kind, text_mask=text_mask)
                    if m is None or not m.any():
                        out, stats = img, None
                    else:
                        # 取色要在擦除之前量（inpaint 之后笔画像素就没了）。FLUX 路径
                        # 也走同一份 measure_ink_color，切引擎不丢「自动取色」。
                        measured = measure_ink_color(img, ink_mask if ink_mask is not None
                                                     else text_mask)
                        out, elapsed = flux_erase.erase_roi(
                            img, m.astype(np.uint8) * 255,
                            steps=int(request.form.get('flux_steps', 4)),
                            dilate=int(request.form.get('flux_dilate', 17)),
                            canvas=flux_canvas)
                        print(f'[flux] erased ROI {img.shape[1]}x{img.shape[0]} '
                              f'@canvas{flux_canvas} in {elapsed:.0f}ms')
                        stats = None
                        if measured is not None:
                            total = int(m.sum())
                            stats = {
                                'text_color': measured[0],
                                'text_ratio': round(total / float(m.size), 4) if m.size else 0.0,
                            }
            except Exception as e:
                import traceback
                traceback.print_exc()
                return json_error(f'flux engine failed: {type(e).__name__}: {e}', 503)
        elif engine == 'lama':
            # big-lama（TorchScript，CPU 可跑，见 lama_erase.py）：掩码与本地擦除 /
            # FLUX 同源（detect_text_mask），LaMa 只负责把掩码里的文字重画成周围的
            # 样子；输出再经环带色彩平面校正 + 羽化贴回，避免色差 / 硬边。模型缺失
            # 时 lama_erase 会在首次请求里自动下载（约 196MB）再加载。
            try:
                lama_dilate = int(request.form.get('lama_dilate', 7) or 7)
            except ValueError:
                lama_dilate = 7
            full_box = request.form.get('full_box') in ('1', 'true', 'yes')
            if full_box and text_mask is not None:
                m = text_mask
            else:
                m = detect_text_mask(img, kind, text_mask=text_mask)
            if m is None or not m.any():
                out, stats = img, None
            else:
                measured = measure_ink_color(img, ink_mask if ink_mask is not None
                                             else text_mask)
                try:
                    out, elapsed = lama_erase.erase_roi(
                        img, m.astype(np.uint8) * 255, dilate=lama_dilate)
                    print(f'[lama] erased ROI {img.shape[1]}x{img.shape[0]} '
                          f'in {elapsed:.0f}ms')
                    stats = None
                    if measured is not None:
                        total = int(m.sum())
                        stats = {
                            'text_color': measured[0],
                            'text_ratio': round(total / float(m.size), 4) if m.size else 0.0,
                        }
                except Exception as e:
                    import traceback
                    traceback.print_exc()
                    return json_error(f'lama engine failed: {type(e).__name__}: {e}', 503)
        elif kind == 'free':
            out, stats = erase_free_roi_floodfill(
                img.copy(), dilate, inpaint_radius,
                text_mask=text_mask, ink_mask=ink_mask)
        else:
            out, stats = erase_bubble_roi(
                img.copy(), dilate, inpaint_radius,
                text_mask=text_mask, ink_mask=ink_mask)

        ok, buf = cv2.imencode('.png', out)
        if not ok:
            return json_error('Failed to encode result', 500)
        resp = send_file(io.BytesIO(buf.tobytes()), mimetype='image/png')
        # 取色结果走响应头：body 必须保持 image/png 二进制（见 processing.md 的
        # base64 → Object URL 迁移），塞进 JSON 会让体积 +33%、又要退回那次治理。
        # 头是 ASCII，没有编码问题；旧客户端不认识这些头会直接忽略。
        if stats:
            resp.headers['X-Text-Color'] = stats.get('text_color', '')
            if stats.get('bg_color'):
                resp.headers['X-Bg-Color'] = stats['bg_color']
            resp.headers['X-Text-Ratio'] = str(stats.get('text_ratio', ''))
        return resp

    except Exception as e:
        import traceback
        traceback.print_exc()
        return json_error(f'{type(e).__name__}: {e}', 500)


if __name__ == '__main__':
    print("=" * 60)
    print("BananaChange 统一后端服务")
    print("=" * 60)
    # 解释器路径要打出来：FLUX 依赖装在 server\.venv 里，用别的解释器启动
    # （比如 IDE 的运行配置指向 anaconda）会在第一次擦除时才报 ModuleNotFoundError。
    print(f"Interpreter:     {sys.executable}")
    print(f"Detection Model: {model_config['model_name']}")
    print(f"Text Seg Model:  comic-text-detector (ONNX, cv2.dnn)")
    print(f"Device: {model_config['device']}")
    print("Listening on http://0.0.0.0:5001")
    print("\nAvailable endpoints:")
    print("  GET  /health  - 健康检查")
    print("  POST /detect  - 文本/气泡检测 (RT-DETR) + 文字像素掩码")
    print("  POST /erase   - 区域文字擦除 (flood fill + inpaint)")
    print("  GET  /fonts   - 编辑器字体列表")
    print("  GET  /fonts/<id> - 字体文件（首次自动下载并缓存）")
    print("=" * 60)

    # 启动时预加载模型：避免首个 /detect 请求等待过久、并发导入竞争
    try:
        init_model()
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[WARN] 模型预加载失败，将在首次 /detect 时重试: "
              f"{type(e).__name__}: {e}")

    # CTD（comic-text-detector）不在启动时加载：它对应前端的「文字掩码精准
    # 擦除」开关，缺文件时还要下 ~90MB。用户开了开关后首个 /detect(with_masks)
    # 才会触发懒加载（attach_text_masks 里），失败自动降级为纯检测框。
    app.run(host='0.0.0.0', port=5001, debug=False, threaded=True)
