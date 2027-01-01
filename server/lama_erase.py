# -*- coding: utf-8 -*-
"""
lama_erase.py
LaMa（big-lama）本地擦除 —— 进程内调用，CPU 即可跑，不需要 CUDA。

要点（见 LaMa 使用说明）：
  - big-lama.pt 是 TorchScript，直接 torch.jit.load 即可，不需要拉 LaMa 源码仓库；
  - 输入高宽必须是 8 的倍数：不足时用 BORDER_REPLICATE 补边，输出再裁回；
  - 模型接收的是「抹掉待修复区后的图 + mask」，不是原图直接送；
  - mask 适度膨胀盖住抗锯齿边；输出做 mask 外环带的线性色彩平面校正 + 羽化贴回，
    避免修复区和周围出现色差 / 硬边；
  - 只在 mask 内采用模型结果，mask 外保持原像素。

模型放在 server/model/big-lama.pt（与其它模型缓存同级），可用环境变量
BANANA_LAMA_MODEL 覆盖。首次使用时若文件缺失会自动从 GitHub Release 下载
（约 196MB）到该路径；需要代理时先设置 HTTPS_PROXY / HTTP_PROXY 环境变量
（例如 http://127.0.0.1:7890）。也可手动下载后放进去跳过下载。
"""
import os
import threading
import time
import urllib.request

import cv2
import numpy as np

MODEL_PATH = os.environ.get(
    'BANANA_LAMA_MODEL',
    os.path.join(os.path.dirname(os.path.abspath(__file__)), 'model', 'big-lama.pt'))
MODEL_URLS = [
    'https://github.com/Sanster/models/releases/download/add_big_lama/big-lama.pt',
]
# 完整权重的字节数（约 196 MB），用于校验下载是否完整（半成品会导致 jit.load 报错）。
EXPECTED_SIZE = 205803670
# 判定「本地已有模型」的最小体积：允许用户自行放置的其它版本权重。
MIN_MODEL_BYTES = 100 * 1024 * 1024

_lock = threading.Lock()
_model = None


def model_available():
    """模型文件是否就位（不加载）。供 /health 汇报与请求前快速拒绝。"""
    try:
        return os.path.isfile(MODEL_PATH) and os.path.getsize(MODEL_PATH) > MIN_MODEL_BYTES
    except OSError:
        return False


def _download():
    """下载 big-lama.pt 到 MODEL_PATH（先写 .part，校验大小后原子替换）。

    失败时清掉半成品并抛出带手动下载地址的异常。
    """
    path = MODEL_PATH
    if model_available():
        return path
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = path + '.part'
    last_err = None
    for url in MODEL_URLS:
        try:
            print(f'[lama] downloading big-lama <- {url}')
            print(f'[lama] 约 196MB，首次使用会等一会儿；也可以手动下载后放到 {path}')
            t0 = time.time()
            req = urllib.request.Request(
                url, headers={'User-Agent': 'BananaChange/1.0 (+model cache)'})
            done = 0
            last_report = 0
            with urllib.request.urlopen(req, timeout=120) as resp, \
                    open(tmp, 'wb') as f:
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
                    if done - last_report >= 8 << 20:
                        last_report = done
                        print(f'[lama]   {done >> 20} MB ...')
            if done != EXPECTED_SIZE:
                raise ValueError(
                    f'incomplete model file ({done} bytes, expected {EXPECTED_SIZE})')
            os.replace(tmp, path)
            print(f'[lama] downloaded {done >> 20} MB in {time.time() - t0:.1f}s -> {path}')
            return path
        except Exception as e:
            last_err = e
            print(f'[lama] download failed ({type(e).__name__}: {e}): {url}')
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
    raise RuntimeError(
        f'LaMa 模型缺失且自动下载失败: {last_err}；请手动下载 {MODEL_URLS[0]} '
        f'并放到 {path}（需要代理时先设置 HTTPS_PROXY / HTTP_PROXY 环境变量）')


def status():
    size = None
    try:
        if os.path.isfile(MODEL_PATH):
            size = os.path.getsize(MODEL_PATH)
    except OSError:
        pass
    return {
        'available': model_available(),
        'model': MODEL_PATH,
        'loaded': _model is not None,
        'device': 'cpu',
        'size': size,
    }


def _load():
    """懒加载 TorchScript 模型；调用方必须持有 _lock。失败不缓存，下次重试。

    本地没有模型文件时先自动下载（见 _download）。
    """
    global _model
    if _model is not None:
        return _model

    path = MODEL_PATH
    if not model_available():
        path = _download()

    import torch
    t0 = time.time()
    try:
        # 传文件对象而不是路径：torch 的 C++ 加载器在 Windows 上打不开含中文的
        # 路径（项目在 D:\A2暂存\... 时会报 fopen errno 2）。
        with open(path, 'rb') as f:
            model = torch.jit.load(f, map_location='cpu')
    except Exception as e:
        raise RuntimeError(
            f'LaMa 模型加载失败（文件不完整时可删除后重新下载）: '
            f'{type(e).__name__}: {e}') from e
    model.eval()
    _model = model
    print(f'[lama] loaded in {time.time() - t0:.1f}s from {path}')
    return _model


def _color_correct(orig_bgr, repaired_bgr, mask):
    """在 mask 外扩一圈的环带上拟合线性色彩偏移平面并加回修复结果。

    每个通道拟合 c(x, y) = a + b·x + c·y（x/y 归一化到 0~1），拟合目标是
    环带上的「原图 - 修复结果」差值。修复结果与周围存在整体色偏时，这一步把
    色偏在环带上的线性趋势补回修复区域。
    """
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
    ring = (cv2.dilate(mask, k) > 0) & (mask == 0)
    ys, xs = np.nonzero(ring)
    if len(ys) < 20:
        return repaired_bgr.astype(np.float32)

    h, w = mask.shape
    a = np.stack([np.ones_like(xs), xs / float(w), ys / float(h)], axis=1).astype(np.float32)
    diff = (orig_bgr.astype(np.float32) - repaired_bgr.astype(np.float32))[ys, xs]
    coef, *_ = np.linalg.lstsq(a, diff, rcond=None)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    plane = (coef[0][None, None, :]
             + coef[1][None, None, :] * (xx / float(w))[..., None]
             + coef[2][None, None, :] * (yy / float(h))[..., None])
    return repaired_bgr.astype(np.float32) + plane


def _feather(mask):
    """mask 高斯羽化得到 alpha（mask 内恒为 1，只在边缘向外过渡）。"""
    m = (mask > 0).astype(np.float32)
    alpha = cv2.GaussianBlur(m, (0, 0), 1.0)
    alpha = np.maximum(alpha, m)
    alpha = cv2.GaussianBlur(alpha, (0, 0), 1.0)
    return alpha[..., None]


def erase_roi(bgr_roi, mask, dilate=7):
    """对单个 ROI 跑 LaMa 擦除，返回 `(擦除后的 BGR 图, 耗时毫秒)`。

    bgr_roi: BGR uint8 图；mask: 与之同尺寸的 0/255 掩码（单通道或三通道均可），
    非零处 = 需要修复的区域。mask 为空时原样返回。dilate 为膨胀核直径，默认 7
    （约向四周扩 3px，盖住抗锯齿边又不至于啃到周围画面）。
    """
    if mask is None:
        return bgr_roi, 0.0
    if mask.ndim == 3:
        mask = mask[:, :, 0]
    if mask.shape[:2] != bgr_roi.shape[:2]:
        raise RuntimeError(f'mask {mask.shape[:2]} != image {bgr_roi.shape[:2]}')

    m = (mask > 127).astype(np.uint8) * 255
    if not m.any():
        return bgr_roi, 0.0
    if dilate > 0:
        m = cv2.dilate(m, cv2.getStructuringElement(
            cv2.MORPH_ELLIPSE, (dilate, dilate)))

    import torch
    with _lock:
        model = _load()

        h, w = bgr_roi.shape[:2]
        # 输入高宽必须是 8 的倍数：不足时补边（图用边界复制，掩码补 0），输出再裁回。
        ph = (8 - h % 8) % 8
        pw = (8 - w % 8) % 8
        img_p = bgr_roi
        mask_bin = (m > 0).astype(np.uint8)
        if ph or pw:
            img_p = cv2.copyMakeBorder(bgr_roi, 0, ph, 0, pw, cv2.BORDER_REPLICATE)
            mask_bin = cv2.copyMakeBorder(
                mask_bin, 0, ph, 0, pw, cv2.BORDER_CONSTANT, value=0)

        t0 = time.time()
        rgb = cv2.cvtColor(img_p, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        img_t = torch.from_numpy(rgb.transpose(2, 0, 1)).unsqueeze(0)
        m_t = torch.from_numpy(mask_bin.astype(np.float32)).unsqueeze(0).unsqueeze(0)
        with torch.no_grad():
            res = model(img_t * (1 - m_t), m_t)
        if isinstance(res, dict):
            res = res.get('inpainted', res)
        if isinstance(res, (tuple, list)):
            res = res[0]
        res = res.detach().cpu()
        rc = res[0].permute(1, 2, 0).numpy()
        rc = np.clip(rc * 255.0, 0, 255).astype(np.uint8)
        rc = cv2.cvtColor(rc, cv2.COLOR_RGB2BGR)[:h, :w]

        # 边缘色彩校正 + 羽化贴回（mask 内采用修复结果，mask 外保持原图像素）。
        corrected = _color_correct(bgr_roi, rc, m[:h, :w])
        alpha = _feather(m[:h, :w])
        out = np.clip(corrected * alpha
                      + bgr_roi.astype(np.float32) * (1 - alpha),
                      0, 255).astype(np.uint8)
        elapsed = (time.time() - t0) * 1000
        return out, elapsed
