# -*- coding: utf-8 -*-
"""
erase.py
区域文字擦除（flood fill 洞检测 + inpaint），移植自
comic-text-translator-lite/scripts/whiten_regions.py 的选区去字算法，
只保留单个 ROI 裁剪图级别的处理（编辑器按区域裁剪后上传）：

  bubble 模式：中心平坦种子 flood fill 底色连通区 R（不预设气泡形状），
               文字 = R 的"洞"（边界不可达），inpaint 只修文字笔画，
               掩码膨胀被边界可达区 ext 挡住，不啃描边。
  free 模式：  中心+四边中点 5 个种子各自 flood fill，取面积最大者为背景，
               洞 = 文字。适合印在画面上的文字（text_free），对渐变背景稳。
"""
import math

import cv2
import numpy as np


def _flood_fill_region(gray, seeds, diff):
    """多种子 FIXED_RANGE flood fill 的并集（不修改 gray）"""
    h, w = gray.shape
    acc = np.zeros((h, w), bool)
    for seed in seeds:
        try:
            mask = np.zeros((h + 2, w + 2), np.uint8)
            flags = (cv2.FLOODFILL_MASK_ONLY | cv2.FLOODFILL_FIXED_RANGE
                     | 8 | (255 << 8))
            cv2.floodFill(gray.copy(), mask, (int(seed[0]), int(seed[1])), 0,
                          loDiff=diff, upDiff=diff, flags=flags)
            acc |= mask[1:-1, 1:-1] > 0
        except cv2.error:
            continue
    return acc


def _edge_reachable(inv):
    """在 ~R 上从 ROI 边界做 4 连通 flood fill → 外部可达区 ext。

    覆盖：气泡外背景、气泡描边、相邻气泡的一切（描边/底/字）。
    4 连通使得文字与描边的"对角粘连"不会让文字漏进 ext。
    """
    h, w = inv.shape
    mask = np.zeros((h + 2, w + 2), np.uint8)
    flags = cv2.FLOODFILL_MASK_ONLY | 4 | (255 << 8)
    work = (inv > 0).astype(np.uint8) * 255
    pts = []
    for x in range(0, w, max(1, w // 10)):
        pts += [(x, 0), (x, h - 1)]
    for y in range(0, h, max(1, h // 10)):
        pts += [(0, y), (w - 1, y)]
    for pt in pts:
        if 0 <= pt[1] < h and 0 <= pt[0] < w and work[pt[1], pt[0]] > 0:
            cv2.floodFill(work, mask, pt, 0, flags=flags)
    return mask[1:-1, 1:-1] > 0


def _flat_seeds_center(gray, max_seeds=5):
    """气泡中心区域找平坦底色种子点（避开文字笔画）。

    底色基准取中心区域（文字所在面）的中位数，而不是整图 median——
    整图 median 会被框外画面带偏（黑底旁白框外是亮场景 / 灰底气泡），
    导致极性判反、种子落到白色笔画上（整个擦除反相）。接受与中心底色
    接近（±40）的平坦 3x3：黑底、白底、中间灰底都适用。
    """
    h, w = gray.shape
    cy, cx = h // 2, w // 2
    q_h, q_w = h // 4, w // 4
    base = float(np.median(gray[q_h:max(q_h + 1, h - q_h),
                                q_w:max(q_w + 1, w - q_w)]))
    seeds = []
    step = max(2, min(h, w) // 10)
    for r in range(0, min(h, w) // 2, step):
        n_ang = 1 if r == 0 else 8
        for k in range(n_ang):
            ang = math.radians(k * 360.0 / n_ang)
            y = int(cy + r * math.sin(ang))
            x = int(cx + r * math.cos(ang))
            if not (0 <= y < h and 0 <= x < w):
                continue
            patch = gray[max(0, y - 1):y + 2, max(0, x - 1):x + 2]
            if (patch.size >= 4 and float(patch.std()) < 10
                    and abs(float(patch.mean()) - base) <= 40):
                seeds.append((x, y))
                if len(seeds) >= max_seeds:
                    return seeds
    if not seeds:
        seeds.append((cx, cy))
    return seeds


# 描边判定的最小亮度差：描边色与底色至少差这么多才算「一圈描边」，
# 低于这个量级就当作底色自身的渐变/网点噪声，不做额外处理。
_OUTLINE_MIN_DELTA = 12


def _outline_mask(gray, allowed, text, med, dark_text, dl):
    """文字描边（黑边/白边）掩码：文字与底色之间那一圈过渡色的连通区。

    宽描边会被 flood fill 吞掉 —— 描边色和底色只差几十灰度时同一个容差能
    一口气爬过去（此时描边并进 R），容差差一点时描边反倒整块成了「洞」。
    两种情况下「洞」里都只剩笔画本身，inpaint 修笔画时采样边界正好落在描边
    上，就补出一团描边色（白字擦完成白团）。所以这里在 allowed（= ~ext）
    里找描边，不管它有没有被并进 R。

    描边是给文字加对比用的，必然落在底色的另一侧：底色亮、文字暗，描边就亮
    （黑字配白边）；底色暗、文字亮，描边就暗。所以只从文字出发，沿「与文字
    反向偏离底色」的像素连通扩张 —— 不会顺着底色自己的渐变漏满整个气泡，
    也不会啃到气泡描边/框外画面。
    """
    side = 1.0 if dark_text else -1.0
    delta = (gray.astype(np.float32) - float(med)) * side
    cand = allowed & (delta > _OUTLINE_MIN_DELTA)
    if not cand.any():
        return np.zeros_like(text)

    # 起点：文字外扩 dl 圈（跨过笔画边缘的抗锯齿过渡带，落到描边上）里的候选像素
    k = np.ones((max(3, dl * 2 + 1),) * 2, np.uint8)
    seed = cand & (cv2.dilate(text.astype(np.uint8), k) > 0)
    if not seed.any():
        return np.zeros_like(text)

    # 与文字相连的那几块候选区就是描边；远处各自连通的候选区（底色渐变而已）不动
    num, labels = cv2.connectedComponents(cand.astype(np.uint8), connectivity=8)
    hit = np.zeros(num, bool)
    hit[np.unique(labels[seed])] = True
    hit[0] = False
    return hit[labels]


def _bgr_to_hex(bgr):
    """BGR 三元组 → '#rrggbb'（前端 CSS 直接用）。"""
    b, g, r = (int(v) for v in bgr[:3])
    clamp = lambda v: max(0, min(255, v))
    return '#%02x%02x%02x' % (clamp(r), clamp(g), clamp(b))


# 取色样本下限：低于这个数一律不认（细笔画小字本来就量不准，宁可回落）。
_INK_MIN_SAMPLES = 16
# 彩色字的 HSV 门槛：白/黑描边与低饱和的抗锯齿过渡带都被挡在外面。
_INK_SAT_MIN = 90
_INK_VAL_MIN = 100
# 高饱和像素至少占掩码的 12% 才当「彩色字」，免得背景里几块彩色画面带偏。
_INK_SAT_MIN_SHARE = 0.12


def _dominant_cluster(px, bin_size=16):
    """3D 颜色量化直方图取峰值簇，返回 `(簇内像素, 簇占比)`。

    抗锯齿把笔画色摊成一条连续过渡带，全量中位数会落在「字色与描边色之间」；
    峰值簇才是笔画核心那一坨纯色。bin 宽 16 级，簇内再取中位数把精度补回 ±8。
    """
    if len(px) < _INK_MIN_SAMPLES:
        return px, 0.0
    q = (np.clip(px, 0, 255) // bin_size).astype(np.int32)
    key = q[:, 0] * 256 + q[:, 1] * 16 + q[:, 2]
    counts = np.bincount(key, minlength=4096)
    peak = int(counts.argmax())
    sel = key == peak
    return px[sel], float(sel.sum()) / len(px)


def measure_ink_color(bgr_roi, text_mask, bg=None):
    """用 comic-text-detector 掩码量原文笔画色。

    取样域只认模型掩码，不用擦除的「洞检测 ∪ 掩码」并集 —— 那个并集是按
    「宁可多擦」调的，混着描边、背景和启发式补进来的结构。掩码把整行连成
    实心条也没关系：颜色聚类能把笔画核心从白边、字间空隙里挑出来。

    实测（tempImage/original.webp，粉紫字 + 白边 / 红字 + 白边）：
      全掩码中位数      #ff9afb / #f6c8cc   ← 被白边稀释
      离底色最远分位    #ffffff             ← 白边离深色底比彩色笔画更远
      本函数            #ee15eb / #bb172c   ← 笔画核心色

    返回 `('#rrggbb', info)`；样本不足 / 颜色不集中时返回 None，调用方回落
    「不覆盖字色」，绝不塞一个淡色糊上去。
    """
    if text_mask is None:
        return None
    text_mask = np.asarray(text_mask).astype(bool)
    if not text_mask.any():
        return None
    px = bgr_roi[text_mask].astype(np.float32)
    if len(px) < _INK_MIN_SAMPLES:
        return None
    if bg is None:
        outside = bgr_roi[~text_mask]
        bg = np.median(outside, axis=0) if outside.size else np.median(px, axis=0)
    bg = np.asarray(bg, np.float32)

    # 1) 彩色字优先：高饱和簇就是笔画，白/黑描边饱和度低进不来。
    hsv = cv2.cvtColor(bgr_roi, cv2.COLOR_BGR2HSV)
    sat = ((hsv[:, :, 1] >= _INK_SAT_MIN)
           & (hsv[:, :, 2] >= _INK_VAL_MIN) & text_mask)
    sat_px = bgr_roi[sat].astype(np.float32)
    sat_share = len(sat_px) / float(len(px))
    if sat_share >= _INK_SAT_MIN_SHARE and len(sat_px) >= _INK_MIN_SAMPLES:
        # 高饱和筛选已经把白/黑描边和抗锯齿过渡带挡掉了，剩下的都是同一支笔
        # 的墨色（明暗略变、量化后散在几个相邻 bin），直接取中位数比只认峰值
        # bin 稳 —— 暗红字实测会被拆成 3~4 个 bin，峰值占比不达标就漏判。
        ink = np.median(sat_px, axis=0)
        spread = float(np.median(np.linalg.norm(sat_px - ink, axis=1)))
        if spread <= 55:
            return _bgr_to_hex(ink), {
                'mode': 'saturated', 'samples': len(sat_px),
                'share': round(sat_share, 3), 'spread': round(spread, 1)}

    # 掩码里有一撮彩色像素、但不足以认定是字色时也不要往下走：白描边离
    # 深色底比彩色笔画更远，contrast 分支必然把它取成 #ffffff。宁可不取色。
    if sat_share >= 0.05 and len(sat_px) >= _INK_MIN_SAMPLES:
        return None

    # 2) 黑白字：离底色最远的 25% 里再取主色簇（抗锯齿离底色近，被甩掉）。
    d = np.linalg.norm(px - bg, axis=1)
    core = px[d >= np.percentile(d, 75)]
    cluster, share = _dominant_cluster(core)
    if len(cluster) < _INK_MIN_SAMPLES:
        cluster, share = core, 1.0
    if len(cluster) < _INK_MIN_SAMPLES:
        return None
    ink = np.median(cluster, axis=0)
    spread = float(np.median(np.linalg.norm(cluster - ink, axis=1)))
    if spread > 55 or share < 0.12:
        return None
    return _bgr_to_hex(ink), {
        'mode': 'contrast', 'samples': len(cluster),
        'share': round(share, 3), 'spread': round(spread, 1)}


def _measure_text_stats(bgr_roi, text, R, dark_text, ink_mask=None):
    """擦除前的文字统计。`text` 只用来算 text_ratio / 极性（擦除策略要用），
    字色一律只从 `ink_mask`（comic-text-detector 掩码）里量。

    没有模型掩码时**不返回 text_color**：启发式并集量出来的淡色拿去嵌字比
    不取色更糟，前端据此回落原字色。
    """
    total = int(text.sum())
    stats = {
        'text_pixels': total,
        'text_ratio': round(total / float(text.size), 4) if text.size else 0.0,
        'inverted': bool(dark_text),
    }
    bg = None
    if R is not None and R.any():
        bg = np.median(bgr_roi[R], axis=0)
        stats['bg_color'] = _bgr_to_hex(bg)
    if ink_mask is not None and ink_mask.any():
        measured = measure_ink_color(bgr_roi, ink_mask, bg=bg)
        if measured is not None:
            stats['text_color'], stats['ink'] = measured
    # 启发式掩码太小、又没量到墨色 → 视为没找到文字（保持旧调用方的语义）。
    # 有模型掩码量到了色时照样返回：关掉精准擦除后擦除这边可能「无事可做」，
    # 但自动取色仍需要这个颜色。
    if total < 8 and 'text_color' not in stats:
        return None
    return stats


# ── 「本地擦除能不能擦干净」的判据（dry-run，不 inpaint）──────────────
#
# 擦除算法内部其实早就知道这一趟靠不靠谱（底色泛洪找没找到底、底色平不平），
# 只是这些信息以前只用于选 inpaint 策略，从没往上传。dry-run 就是把它们原样
# 回传，让前端在**擦之前**决定这一格是「擦除 + 嵌字」还是「冻结等 AI 重绘」。
#
# 判据只用两条（实测见 dryrun 冒烟测试）：
#  - bg_std：底色区 R 的灰度标准差 —— **唯一真正能区分的信号**。纯色泡底
#    实测 0.5~0.8，渐变 ~28，网点 ~66，噪声 ~35。`_inpaint_holes` 里 flat_fill
#    的门槛是 12（"够平就平铺中位色"），24 是「明显不平」的一档。
#  - bg_frac < 0.08：泛洪几乎没找到底色（`_pick_bubble_bg` 窗口的下限）。
#    典型是框紧贴文字时 R 退化成文字本身（注释里实测只覆盖 4.5%），此时洞
#    = 整块画面，擦除会把整个框抹平。
#
# 刻意**不用**的两条（都踩过坑）：
#  - `windowed`（三档容差都没落进 0.08~0.85 窗口）：窗口上限 0.85 不是泄漏
#    指示 —— 框完全落在气泡里时 R 占比就是 0.92+，白底黑字这种最普通的情形
#    必然 windowed=False（`_pick_bubble_bg` 注释自己写着）。真正的「漏到框外」
#    由 bg_std 兜住（R 吞进画面后必然不平）。
#  - `text_ratio`（洞里的文字占比）：它取决于框裁得多紧 —— 大气泡里的小字
#    天然很低，但那种框擦得干干净净。把它当复杂度会把好框全冻掉。
COMPLEX_BG_STD = 24.0
COMPLEX_MIN_BG_FRAC = 0.08


def _representative_bg_color(bgr_roi, R=None, text_mask=None):
    """「实测底色」：整格平铺时最合适的那个颜色（'#rrggbb'）。

    擦除 stats 里的 `bg_color` 只在泛洪找到底色时才有，而**复杂背景恰恰是找不到
    底色的那一批** —— 于是最需要平铺的框反而拿不到实测色、只能回落纯白。所以这里
    独立算一份，三档回落：

      1. 有 comic-text-detector 掩码：非文字像素的中位色（最贴近「底色」）；
      2. R（泛洪底色区）覆盖够大（≥2%）：R 的中位色；
      3. 都没有：整块 ROI 的主色簇（文字通常只占少数，背景占多数）。

    永远返回一个颜色，绝不返回 None —— 平铺是「拿一个颜色盖住这一格」，没有颜色
    就只能涂白，那正是要避免的事。
    """
    h, w = bgr_roi.shape[:2]
    size = h * w
    if text_mask is not None:
        tm = np.asarray(text_mask).astype(bool)
        if tm.shape[:2] == (h, w) and tm.any() and int((~tm).sum()) >= max(16, 0.05 * size):
            return _bgr_to_hex(np.median(bgr_roi[~tm], axis=0))
    if R is not None and int(R.sum()) >= max(16, 0.02 * size):
        return _bgr_to_hex(np.median(bgr_roi[R], axis=0))
    px = bgr_roi.reshape(-1, 3)
    cluster, _share = _dominant_cluster(px)
    if len(cluster) >= _INK_MIN_SAMPLES:
        return _bgr_to_hex(np.median(cluster, axis=0))
    return _bgr_to_hex(np.median(px, axis=0))


def _fill_metrics(metrics, gray, R, text, stats, bgr_roi=None, text_mask=None):
    """把这一趟的底色 / 文字统计写进 metrics（None = 调用方不关心）。"""
    if metrics is None:
        return
    size = float(gray.size) or 1.0
    r_sum = int(R.sum()) if R is not None else 0
    metrics['bg_frac'] = round(r_sum / size, 4)
    metrics['bg_std'] = round(float(gray[R].std()), 2) if r_sum > 0 else 0.0
    metrics['text_pixels'] = int(text.sum())
    metrics['text_ratio'] = stats.get('text_ratio', 0.0) if stats else 0.0
    metrics['text_color'] = stats.get('text_color') if stats else None
    # 实测底色独立算（见 _representative_bg_color）：stats 里的 bg_color 在复杂
    # 背景上必然是 None，而那正是唯一要用它的情形。
    metrics['bg_color'] = (
        _representative_bg_color(bgr_roi, R, text_mask) if bgr_roi is not None
        else (stats.get('bg_color') if stats else None))


def assess_roi_complexity(bgr_roi, kind='bubble', text_mask=None):
    """不改动画面，只评估「本地擦除能不能把这一格擦干净」。

    走的是与真正擦除**完全相同**的底色泛洪 + 洞检测（同一个 `_inpaint_holes`，
    只是 dry_run 提前返回），所以判据与实际擦除效果同源，不会各说各话。

    返回 {'verdict': 'flat' | 'complex', 'reasons': [...], 原始度量...}。
    'complex' = 预计擦不干净（调用方应冻结这一格，而不是先擦出一团糊）。
    """
    metrics = {}
    if kind == 'free':
        erase_free_roi_floodfill(bgr_roi, dry_run=True, metrics=metrics,
                                 text_mask=text_mask)
    else:
        erase_bubble_roi(bgr_roi, dry_run=True, metrics=metrics,
                         text_mask=text_mask)

    reasons = []
    if metrics.get('bg_std', 0.0) >= COMPLEX_BG_STD:
        reasons.append('bg-not-flat')
    if metrics.get('bg_frac', 0.0) < COMPLEX_MIN_BG_FRAC:
        reasons.append('bg-not-found')

    return {'verdict': 'complex' if reasons else 'flat',
            'reasons': reasons,
            'kind': kind,
            **metrics}


def _inpaint_holes(bgr_roi, gray, R, dl, rad, text_mask=None, ink_mask=None,
                   dry_run=False, metrics=None, mask_out=None):
    """文字 = R 的洞 ∩ 与底色差异大，再并上文字描边（见 _outline_mask）；
    inpaint 两轮，掩码不越 ext（气泡描边/框外画面）。

    `text_mask` 是可选的外部文字掩码（comic-text-detector 的整页分割掩码裁到
    本 ROI 的部分），与洞检测结果取并集：洞检测负责细微处（省略号下半截、
    小号注音这些模型常漏的），外部掩码负责洞检测失效的情形（彩色字灰度差
    <50 阈值后只剩几个像素、极性判反）。两者失效区域基本不重叠，并集严格
    不劣于任何单边。

    `ink_mask` **只用于取色、不参与擦除**。关闭「文字掩码精准擦除」时前端仍会
    送一份模型掩码给自动取色用（擦除走纯洞检测），两者必须分开——否则关掉
    开关也会被掩码擦掉一圈。

    返回 `(擦除后的 ROI, stats)`；stats 是这次的取色量测（没找到文字时为 None），
    量测必须在 inpaint 之前做 —— inpaint 之后笔画像素就没了。
    """
    h, w = gray.shape
    have_mask = text_mask is not None and bool(text_mask.any())

    if R is not None and R.any():
        ext = _edge_reachable(~R)
        holes = (~R) & (~ext)
        med = float(np.median(gray[R]))
    else:
        # R 退化（flood fill 没找到底色）但有外部掩码：照样干活，只是没有
        # 可靠的 ext 约束和 bg_color 取色。
        if not have_mask:
            _fill_metrics(metrics, gray, R, np.zeros((h, w), bool), None,
                          bgr_roi, text_mask)
            return bgr_roi, None
        ext = np.zeros((h, w), bool)
        holes = np.zeros((h, w), bool)
        bg = ~text_mask
        med = float(np.median(gray[bg])) if bg.any() else float(np.median(gray))

    # 文字比底色「暗还是亮」**不能**看底色自身的明暗（med >= 128 就当亮底暗字）：
    # 中灰底 + 更亮的字（典型如灰紫气泡 156 + 白字 255）会被判反 ——
    # text = holes & (gray < med - 50) 里只剩个位数像素，整条擦除静默空转。
    # 改成看洞里的证据：两侧都比一遍，哪一侧的像素多就认哪一侧。
    dark = holes & (gray < med - 50)
    light = holes & (gray > med + 50)
    protect = None
    if have_mask:
        # 有外部掩码时极性直接看掩码像素的明暗：模型已经指认了哪些像素是字，
        # 它们的中位灰度 vs 底色就是字的极性 —— 彩色字靠洞内证据比票本来就弱，
        # 这正是判反翻车的高发区。
        dark_text = float(np.median(gray[text_mask])) <= med
        side = dark if dark_text else light
        # 保护区：与 ROI 边界相连的「极性同色」结构 = 气泡描边 / 框外画面，
        # 不是文字 —— 文字在框内，与边界隔着一圈底色；模型掩码本身当屏障，
        # 文字也不会被连进来。没有它，R 顺着渐变泄漏、把描边外的背景也吞进 R
        # 时（实测一框 R=71% 连框外都吞了），描边环会从 ext 里孤立出来掉进
        # holes，被当成文字膨胀擦掉 —— 这就是「擦字连描边一起啃」的根源。
        cand = (side & (~text_mask)).astype(np.uint8)
        num, labels = cv2.connectedComponents(cand, connectivity=4)
        border = np.zeros(num, bool)
        border[np.unique(np.concatenate(
            (labels[0], labels[-1], labels[:, 0], labels[:, -1])))] = True
        border[0] = False
        protect = border[labels]
        # 掩码旁边 3px 内不保护：那里是文字的抗锯齿边，必须让残留清理够得着。
        protect &= ~(cv2.dilate(text_mask.astype(np.uint8),
                                np.ones((3, 3), np.uint8)) > 0)
        # 启发式增量只收掩码附近的：并集的本意是抓贴着文字的漏网细节
        # （省略号下半截、小注音），远处的洞在 R 泄漏时全是不该擦的结构。
        near_band = cv2.dilate(text_mask.astype(np.uint8),
                               np.ones((31, 31), np.uint8)) > 0
        text = (side & near_band & ~protect) | text_mask
    else:
        dark_text = int(dark.sum()) >= int(light.sum())
        text = dark if dark_text else light
    # 取色只认模型掩码：擦除用的 `text` 是「宁可多擦」的并集，不能拿来量墨色。
    # 擦除本身就用掩码时（ink_mask 没单独给），同一份掩码也是最好的取色域。
    ink = ink_mask if ink_mask is not None else (
        text_mask if have_mask else None)
    # 外部引擎（FLUX）只要掩码、不要画面：把这一趟实际认定的文字区交出去。
    # 走的是同一套泛洪 + 洞检测，所以与本地擦除看到的是同一批像素。
    if mask_out is not None:
        mask_out['text'] = text.copy()
    if not text.any():
        # 启发式一个像素都没找到，但自动取色仍要工作（关掉精准擦除后擦除就是
        # 纯洞检测，这块可能本来就不用动）。有模型掩码就把墨色量出来带走。
        if ink is None or not ink.any():
            _fill_metrics(metrics, gray, R, text, None, bgr_roi, text_mask)
            return bgr_roi, None
        stats = _measure_text_stats(bgr_roi, text, R, dark_text, ink_mask=ink)
        _fill_metrics(metrics, gray, R, text, stats, bgr_roi, text_mask)
        return bgr_roi, stats

    stats = _measure_text_stats(bgr_roi, text, R, dark_text, ink_mask=ink)
    _fill_metrics(metrics, gray, R, text, stats, bgr_roi, text_mask)
    if dry_run:
        # 判据已经齐了（底色泛洪 + 洞检测 + 取色统计），inpaint 是这里最贵的一步
        # （实测 400x600 就要 80~100ms，整页尺寸的框到秒级）—— 预测「擦不干净」
        # 只需要前者，提前返回。
        return bgr_roi, stats

    # 文字 + 描边一起擦：只擦笔画的话，inpaint 的采样边界正好落在宽描边上，
    # 补出来的是描边色（白团）；描边掩码只往"与文字反向偏离底色"的方向长。
    #
    # 有外部掩码时跳过 _outline_mask：它按「比 R 中位数亮/暗 12」找描边，而
    # R 顺着渐变泄漏时 med 会被拉偏低（实测 180 vs 真实泡底 210），整个白泡
    # 底都成了「描边候选」，文字又直接印在泡底上（没有独立的白描边圈），种子
    # 一落整片亮区连成一个组件被吞掉 —— 气泡上半的阴影月牙就这么被擦白的。
    # CTD 掩码本身涵盖文字及其描边，不需要这层兜底。
    erase_src = text
    if not have_mask:
        erase_src = erase_src | _outline_mask(gray, ~ext, text, med, dark_text, dl)

    # 掩码膨胀抓抗锯齿边，但被 ext / 保护区挡住（不啃气泡描边、不越界到邻气泡）
    m = cv2.dilate(erase_src.astype(np.uint8),
                   np.ones((dl * 2 + 1, dl * 2 + 1), np.uint8))
    m = (m > 0) & (~ext)
    if protect is not None:
        m &= ~protect
    if have_mask:
        # 原始掩码像素无条件擦（不裁 ext/protect：它是模型逐像素指认的文字。
        # ext 的本职是挡启发式洞误啃描边，但 R 不完整时它连气泡内的渐变都会
        # 划成「外部可达」，一个框一半的掩码会被这样杀掉）。膨胀环不跟着豁免
        # —— 无约束的膨胀环会把贴近文字的描边/阴影一起吞掉。
        m |= text_mask

    # R 足够平坦（纯白/纯黑泡底）时掩码直接平铺 R 中位色，不扩散：TELEA 的
    # 采样带里有暗像素时会把灰色晕进填充区 —— 文字在窄气泡里几乎顶到描边，
    # 四角离描边最近，实测填出四团灰痕。平坦底色下中位色就是正确答案。
    #
    # 判据不看 have_mask：底色平不平是图像自身的属性，与掩码来自模型还是洞检测
    # 无关。反过来，把它锁在 have_mask 上代价极大：关掉「文字掩码精准擦除」后每
    # 一帧都要走全量 TELEA —— 实测 400x600、掩码占 3~4% 就要 80~100 ms，整页尺寸
    # 的框直接到秒级（gen_free_text 单次 14.8s），而平铺只是一次 numpy 赋值。
    zone = m & ~ext
    flat_fill = None
    if (zone.any() and R is not None and R.any()
            and float(gray[R].std()) < 12
            # R 顺着渐变爬到泡外、吞掉大半 ROI 时它的中位色不再代表泡底
            and R.sum() <= 0.85 * gray.size):
        # 洞必须被这层平坦底色包住：zone 紧邻的那一圈以 R 为主时，平铺才是「填回
        # 底色」；否则是「拿别处的颜色盖住一块画面」（free 模式在渐变/画面上偶尔
        # 会把整片异色区域判成文字），那种情况宁可交回 TELEA，也别留下硬边色块。
        ring = cv2.dilate(zone.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        ring &= ~zone
        if not ring.any() or (ring & R).sum() >= 0.6 * ring.sum():
            flat_fill = np.median(bgr_roi[R], axis=0)

    if flat_fill is not None:
        roi = bgr_roi.copy()
        roi[zone] = flat_fill
        rest = m & ~zone
        if rest.any():
            roi = cv2.inpaint(roi, rest.astype(np.uint8) * 255, rad,
                              cv2.INPAINT_TELEA)
    else:
        roi = cv2.inpaint(bgr_roi, (m.astype(np.uint8)) * 255, rad,
                          cv2.INPAINT_TELEA)

    # 二轮：清文字附近的浅残留（同样不越 ext / 保护区）
    g2 = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    near = cv2.dilate(erase_src.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
    if dark_text:
        residue = near & (g2 < med - 35) & (~ext)
    else:
        residue = near & (g2 > med + 35) & (~ext)
    if have_mask:
        # 模型掩码周边的残留不裁 ext（理由同上），且两侧极性都查：跳过了
        # _outline_mask，模型漏掉的白描边（暗字）/黑描边（亮字）会以与文字
        # 相反的极性留在这里
        near_m = cv2.dilate(text_mask.astype(np.uint8),
                            np.ones((5, 5), np.uint8)) > 0
        diff = (g2 < med - 35) | (g2 > med + 35)
        residue |= near_m & diff & (~protect)
    if residue.any():
        roi = cv2.inpaint(roi, (residue.astype(np.uint8)) * 255,
                          max(3, rad - 3), cv2.INPAINT_TELEA)
    return roi, stats


def _border_seeds(gray):
    """ROI 四边中点当种子：框完全落在底色里时，边框像素就是底色。"""
    h, w = gray.shape
    cy, cx = h // 2, w // 2
    return [(cx, 3), (cx, h - 4), (3, cy), (w - 4, cy)]


def _pick_bubble_bg(gray, seeds):
    """从给定种子选出「底色区」R。

    flood fill 面积异常（描边破损泄漏/底色渐变断裂）时逐级收缩容差重试；
    三档都没落进「合理面积」窗口时，用面积最大的那次 fill 当底色 ——
    与前端本地兜底算法（services/textErase.ts）同一套做法。

    返回 `(R, windowed)`：`windowed=False` 表示三档容差都没落进「合理面积」
    窗口，R 是兜底挑出来的 —— 调用方据此判断这个种子策略是不是没找对底色。
    """
    best = None
    for diff in (40, 22, 12):
        r = _flood_fill_region(gray, seeds, diff)
        frac = r.sum() / float(gray.size)
        if 0.08 <= frac <= 0.85:
            return r, True
        if best is None or r.sum() > best.sum():
            best = r

    # 窗口没命中时不能退回「内接椭圆」兜底（历史实现）：R = 椭圆时，椭圆外的
    # 一切都能从 ROI 边界连通到，于是全部落进 ext，holes = ~R & ~ext 成了空集，
    # inpaint 无掩码可修 —— 实测白底黑字（底色占比 0.92+，最普通的一种情形）
    # 就是这样被一个像素都擦不掉的。
    #
    # 只有连最大那次 fill 都几乎吞掉整块 ROI（≥99.5%）时才退回椭圆：那说明填充
    # 顺着抗锯齿/渐变把文字一起爬过去了，拿它当底色本来也没有洞可修。
    best_frac = best.sum() / float(gray.size) if best is not None else 0.0
    if best is not None and best_frac < 0.995:
        return best, False

    h, w = gray.shape
    yy, xx = np.ogrid[:h, :w]
    cx, cy = (w - 1) / 2, (h - 1) / 2
    rx, ry = max(1.0, w / 2 - 3), max(1.0, h / 2 - 3)
    return ((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2 <= 1.0, False


def erase_bubble_roi(bgr_roi, dl=3, rad=6, text_mask=None, ink_mask=None,
                     dry_run=False, metrics=None, mask_out=None):
    """气泡区域擦除：flood fill 底色 → 洞 = 文字。

    `text_mask`（可选）：comic-text-detector 文字掩码裁到本 ROI 的部分，
    与洞检测结果取并集后再擦（见 _inpaint_holes），形状须与 bgr_roi 一致。
    `ink_mask`（可选）：只给取色用的模型掩码，**不参与擦除** —— 关掉「文字
    掩码精准擦除」时擦除走纯洞检测，但自动取色仍要它圈笔画。

    只用中心平坦种子在「框比文字大一圈」时最稳；框紧贴文字时会失效：框里大半
    是字，中心区中位数就成了文字色，平坦种子落在笔画上 → R 退化成文字本身（实测
    只覆盖 4.5%），其余像素全部「边界可达」→ 洞只剩十几个像素 → 擦掉一片垃圾、
    一个字都没动。所以中心种子没能找到「面积合理」的底色时，改用四边中点当种子
    再来一次（框在底色里时，边框就是底色），那次找到合理底色才采纳。

    返回 `(擦除后的 ROI, stats)`，stats 见 _measure_text_stats。

    `dry_run=True` 时只做判据（不 inpaint，画面原样返回），`metrics` 会被填上
    这一趟的底色 / 文字统计 —— 见 assess_roi_complexity。
    """
    gray = cv2.cvtColor(bgr_roi, cv2.COLOR_BGR2GRAY)

    R, windowed = _pick_bubble_bg(gray, _flat_seeds_center(gray))
    roi, stats = _inpaint_holes(bgr_roi, gray, R, dl, rad,
                                text_mask, ink_mask,
                                dry_run=dry_run, metrics=metrics,
                                mask_out=mask_out)
    # 中心种子找对了底色就到此为止（找到的掩码太小也视为没找对：实测退化的那次
    # text_ratio 只有 0.002，正常情形都在 0.03 以上）。
    if windowed and stats is not None and stats.get('text_ratio', 0) >= 0.01:
        if metrics is not None:
            metrics['bg_windowed'] = True
        return roi, stats

    R2, windowed2 = _pick_bubble_bg(gray, _border_seeds(gray))
    if windowed2:
        if metrics is not None:
            metrics['bg_windowed'] = True
        return _inpaint_holes(bgr_roi, gray, R2, dl, rad,
                              text_mask, ink_mask,
                              dry_run=dry_run, metrics=metrics,
                              mask_out=mask_out)
    if metrics is not None:
        metrics['bg_windowed'] = False
    return roi, stats


def erase_free_roi_floodfill(bgr_roi, dl=3, rad=6, text_mask=None, ink_mask=None,
                             dry_run=False, metrics=None, mask_out=None):
    """text_free 擦除：中心+四边中点 5 个种子各自 flood fill 取并集作为背景 R
    → 洞 = 文字。对渐变背景稳。

    `text_mask`（可选）：comic-text-detector 文字掩码裁到本 ROI 的部分，
    与洞检测结果取并集后再擦（见 _inpaint_holes），形状须与 bgr_roi 一致。
    `ink_mask`（可选）：只给取色用的模型掩码，不参与擦除。

    并集而不是"面积最大者"：印在画面上的字，背景常由几块色调不同的区域拼成
    （天空/地面/网点/描线），只留最大的那一块，其余区域就成了"边界可达"的
    外部 —— 文字一旦和它们相连（比如字压在某块底色差异大的画面元素上），整块
    文字会被划进 ext，一个像素都擦不掉。种子落在文字上时那一次 fill 很小，
    并集不会被带偏。

    返回 `(擦除后的 ROI, stats)`，stats 见 _measure_text_stats。

    `dry_run=True` 时只做判据（不 inpaint，画面原样返回），`metrics` 会被填上
    这一趟的底色 / 文字统计 —— 见 assess_roi_complexity。free 模式没有
    `_pick_bubble_bg` 那种「面积窗口」概念，所以 bg_windowed 恒为 None。
    """
    gray = cv2.cvtColor(bgr_roi, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape
    cy, cx = h // 2, w // 2
    cand = [(cx, cy), (cx, 3), (cx, h - 4), (3, cy), (w - 4, cy)]
    if metrics is not None:
        metrics['bg_windowed'] = None
    return _inpaint_holes(bgr_roi, gray, _flood_fill_region(gray, cand, 35),
                          dl, rad, text_mask, ink_mask,
                          dry_run=dry_run, metrics=metrics, mask_out=mask_out)


def detect_text_mask(bgr_roi, kind='bubble', text_mask=None):
    """只取「这一格哪些像素是文字」的掩码，不擦除、不 inpaint。

    给外部擦除引擎（FLUX，见 flux_erase.py）用：它需要一张掩码，但对画面本身
    一无所知。走的是与本地擦除**同一套**底色泛洪 + 洞检测（dry_run），所以
    两者圈定的是同一批像素 —— 换引擎不会换掉「要擦哪儿」的定义。

    有 CTD 模型掩码（text_mask）时也照样走这条路径：掩码传进去与洞检测取并集
    （见 _inpaint_holes），而不是直接拿它当结果。早期这里直接返回 text_mask，
    结果开了「文字掩码精准擦除」之后 FLUX 的擦除范围比本地还窄 —— CTD 常漏的
    省略号下半截、小号注音，本地靠掩码 31px 邻域内的洞检测兜住了，FLUX 却兜不住。

    返回 bool 掩码，形状与 bgr_roi 一致。
    """
    out = {}
    if kind == 'free':
        erase_free_roi_floodfill(bgr_roi, text_mask=text_mask,
                                 dry_run=True, mask_out=out)
    else:
        erase_bubble_roi(bgr_roi, text_mask=text_mask,
                         dry_run=True, mask_out=out)
    return out.get('text', np.zeros(bgr_roi.shape[:2], bool))
