import { Region, RedrawIntent, RegionTextMask, effectiveIntentOf } from '../types';
import { loadImage, releaseObjectURL, previewPixelSize, PREVIEW_MAX_PX } from './imageUtils';
import { eraseTextInCanvasAuto, eraseTextInCanvasViaBackend, assessEraseViaBackend, fluxTimeoutMs, EraseKind, EraseEngine, EraseStats, EraseAssessment } from './textErase';
import { runWithConcurrency } from './concurrencyUtils';
import { layoutText, drawTextLayout, measureLayoutBlock } from './textLayout';

/**
 * Compositing pipeline for the in-place manga text editor.
 *
 * For each edited region the final patch is rebuilt from scratch:
 *   original crop  →  flood-fill erasure (optional)  →  whiteout (optional)
 *   →  typeset text
 *
 * Everything is derived from data stored on the Region, so any layer can be
 * toggled (e.g. undo erasure while keeping the typeset text) and the patch
 * re-rendered deterministically. The erased base is cached per
 * region+geometry because erasure is the only expensive step.
 */

/**
 * Encoding for the patch blobs.
 *
 * PNG is lossless, but its encoder dominated interactive editing: measured
 * 0.4–2.8 s per text edit (the patch canvas grows with the text-overflow
 * margin) against ~10–50 ms for WebP at this quality. Each patch is rebuilt
 * from the original pixels, so the lossy encode never compounds. Switch back
 * to 'image/png' for pixel-exact patches — browsers that cannot encode WebP
 * fall back to PNG on their own.
 */
const PATCH_IMAGE_TYPE = 'image/webp';
const PATCH_IMAGE_QUALITY = 0.94;

/**
 * 这个字色算不算「深色」—— 黑底预览时用它决定要不要把字翻成白色。
 *
 * undefined 按默认黑字处理（排版引擎的默认色）；只认 #rgb / #rrggbb，其它写法
 * （rgb()、颜色名、渐变）一律当深色，宁可多翻一次也不让字压在黑底上消失。
 */
const isDarkColor = (color?: string): boolean => {
  if (!color) return true;
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return true;
  const hex = match[1].length === 3
    ? match[1].split('').map(c => c + c).join('')
    : match[1];
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
};

/**
 * Encoding for the erased-ROI cache (内存缓存与落盘用的是同一份 Blob)。
 *
 * PNG 无损，但擦除 ROI 通常不小（气泡 ∪ 文本框 + 8px 边距），PNG 编码本身就要
 * 几十到几百毫秒，落盘一条也常是几百 KB —— 尺寸和耗时不划算。改用高质量 WebP：
 * 体积通常小接近一个数量级，编码也快得多（浏览器不支持编码 WebP 时会自动回退成
 * PNG，只是大一点，不影响正确性）。
 *
 * 有损但不会累积：这份 ROI 只在几何变化时重算一次，之后每一版贴图都是从它重新
 * 画出来再编码的（贴图自己也是 WebP，见上），不存在「对同一张位图反复编码」的
 * 代际损失。0.95 在照片 / 渐变背景上肉眼基本无差。
 */
const ERASE_IMAGE_TYPE = 'image/webp';
const ERASE_IMAGE_QUALITY = 0.95;

const canvasToObjectURL = (
  canvas: HTMLCanvasElement,
  type: string = PATCH_IMAGE_TYPE,
  quality: number = PATCH_IMAGE_QUALITY
): Promise<string> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(URL.createObjectURL(blob));
      else reject(new Error('canvas.toBlob returned null'));
    }, type, quality);
  });

/** Same as canvasToObjectURL but hands back the Blob itself (擦除缓存要落盘). */
const canvasToBlob = (
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number
): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('canvas.toBlob returned null'));
    }, type, quality);
  });

export interface ErasedCacheEntry {
  geomKey: string;
  url: string;
  /** Decoded copy of `url`: every later patch redraws this ROI, so keeping the
   *  element avoids a blob decode (~20 ms measured) per composite.
   *  「整页擦除」时这里直接放整页 canvas（url 为空串），不落盘。 */
  img?: HTMLImageElement | HTMLCanvasElement;
  /** Offset of the region crop inside the cached ROI image (px). */
  dx: number;
  dy: number;
  /** Cached ROI size (px). */
  w: number;
  h: number;
  /** 擦除时量到的原文墨色 / 底色（后端 /erase 响应头，离线时是本地算法统计）。
   *  存在缓存条目上是因为同一个几何只会擦一次，但每一版贴图都要用这个颜色。 */
  textColor?: string;
  bgColor?: string;
}

/**
 * 擦除缓存的持久化适配器（可选）。
 *
 * 内存缓存未命中时先问它要一条 —— 命中就整条像素管线都不用跑（会话重开、切页
 * 回来都算命中）；新擦出来的结果交给它落盘。真正的持久键由实现方拼（要把图片 id、
 * 底图变体这些调用方上下文算进去），所以这里只传 regionId + geomKey。
 */
export interface EraseCachePersist {
  /** 取一条已落盘的擦除结果；没有返回 null。 */
  load: (regionId: string, geomKey: string) => Promise<ErasedCacheEntry | null>;
  /** 落盘一条新擦除结果（best-effort，不阻塞合成）。 */
  save: (regionId: string, entry: ErasedCacheEntry, blob: Blob) => void;
}

const regionGeomKey = (region: Region): string =>
  `${region.x.toFixed(3)},${region.y.toFixed(3)},${region.width.toFixed(3)},${region.height.toFixed(3)}`;

/**
 * Margin (px) added around the erase box. `whiten_regions.py` uses
 * `--expand 4` on the bubble box; 8 gives anti-aliased outlines a bit more
 * room without dragging in unrelated art.
 */
const ERASE_EXPAND_PX = 8;

/** LaMa 的局部修复上下文（px）：在擦除框 / 气泡外扩这么多像素取 ROI，给模型
 *  足够的周围画面作参考（与 md「每块 bbox 外扩 160px 上下文」一致）。ROI 过小
 *  会让平滑背景的接缝更明显。 */
const LAMA_CONTEXT_PX = 160;

/** Backend eraser tuning, matching whiten_regions.py's recommended values. */
const ERASE_DILATE = 5;
const ERASE_INPAINT_RADIUS = 7;

/** A bubble box is only used when it isn't wildly bigger than the text box
 *  (guards against a mis-detected page-spanning "bubble"). */
const MAX_BUBBLE_AREA_RATIO = 16;

/**
 * Upper bound for the patch's text-overflow margin, as a fraction of the box
 * per side. The margin is what makes an over-long translation visible (the
 * canvas deliberately does not clip it back), but letting it grow without
 * limit turns a big overflow into a canvas many times the box area: slow to
 * encode/decode/redraw, heavy on memory and storage, and — since the patch is
 * positioned at anchor ± margin — it would cover neighbouring bubbles. Half a
 * box per side is far more than needed to show "this does not fit".
 */
const MAX_PATCH_MARGIN_RATIO = 0.5;

export const regionToPx = (r: Region, imgW: number, imgH: number) => ({
  x1: (r.x / 100) * imgW,
  y1: (r.y / 100) * imgH,
  x2: ((r.x + r.width) / 100) * imgW,
  y2: ((r.y + r.height) / 100) * imgH,
});

export interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Erase ROI in image pixels = union(region box, parent bubble box) grown by
 * ERASE_EXPAND_PX and clamped to the image.
 *
 * Why this matters: the eraser's `_edge_reachable` starts its flood fill FROM
 * THE ROI BORDER, so the border decides what counts as "outside". With a crop
 * that ends exactly on the text box, the border lands on bubble outline or on
 * the text itself — outline and text become indistinguishable and either the
 * outline gets eaten or edge text survives. Giving the crop the whole bubble
 * plus a margin of outside background reproduces the geometry
 * whiten_regions.py works with (bubble box + `--expand`).
 *
 * `contextBubbles` are the detected `bubble`-class boxes of the same image
 * (stored as context-only regions). Matching = the bubble whose box contains
 * the region centre and whose own centre is closest (same idea as
 * `match_bubbles`), so manually drawn boxes benefit too.
 */
/**
 * 包含 `region` 中心、且面积不过分夸张（≤ MAX_BUBBLE_AREA_RATIO 倍）的 `bubble`
 * 框，取中心最近的一个；没有则 null。
 *
 * 两处用它：1) 擦除 ROI 要把整只气泡并进来（resolveEraseRect）；2) 决定擦除模式
 * —— 被气泡框包住的文字就是「泡内文字」，底色是那层泡底，该走 bubble 模式
 * （见 compositeRegionPatch）。
 */
export const findCoveringBubbleBox = (
  region: Region,
  contextBubbles: Region[] | undefined,
  imgW: number,
  imgH: number
): ReturnType<typeof regionToPx> | null => {
  const self = regionToPx(region, imgW, imgH);
  const selfArea = Math.max(1, (self.x2 - self.x1) * (self.y2 - self.y1));
  const cx = (self.x1 + self.x2) / 2;
  const cy = (self.y1 + self.y2) / 2;
  let best: ReturnType<typeof regionToPx> | null = null;
  let bestDist = Infinity;
  for (const b of contextBubbles ?? []) {
    if (b.id === region.id || b.detectedClass !== 'bubble') continue;
    const bb = regionToPx(b, imgW, imgH);
    // Region centre must be inside the bubble box.
    if (cx < bb.x1 || cx > bb.x2 || cy < bb.y1 || cy > bb.y2) continue;
    if ((bb.x2 - bb.x1) * (bb.y2 - bb.y1) > selfArea * MAX_BUBBLE_AREA_RATIO) continue;
    const d = ((bb.x1 + bb.x2) / 2 - cx) ** 2 + ((bb.y1 + bb.y2) / 2 - cy) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = bb;
    }
  }
  return best;
};

export const resolveEraseRect = (
  region: Region,
  contextBubbles: Region[] | undefined,
  imgW: number,
  imgH: number,
  expandPx: number = ERASE_EXPAND_PX
): PxRect => {
  const self = regionToPx(region, imgW, imgH);
  let { x1, y1, x2, y2 } = self;
  const best = findCoveringBubbleBox(region, contextBubbles, imgW, imgH);
  if (best) {
    x1 = Math.min(x1, best.x1);
    y1 = Math.min(y1, best.y1);
    x2 = Math.max(x2, best.x2);
    y2 = Math.max(y2, best.y2);
  }

  x1 = Math.max(0, Math.floor(x1 - expandPx));
  y1 = Math.max(0, Math.floor(y1 - expandPx));
  x2 = Math.min(imgW, Math.ceil(x2 + expandPx));
  y2 = Math.min(imgH, Math.ceil(y2 + expandPx));
  return {
    x: x1,
    y: y1,
    w: Math.max(1, Math.round(x2 - x1)),
    h: Math.max(1, Math.round(y2 - y1)),
  };
};

/**
 * 「擦除 ROI → 目标画布」的贴回窗口。返回源窗口（ROI 内坐标）与偏移，坐标与目标
 * 画布无关，由调用方决定画到哪：合成器画进 patch canvas 的 (mx + offX, my + offY)，
 * 「翻译前预擦除整页」画进整页 canvas 的 (cropX + offX, cropY + offY)。
 *
 * 只取该框自己 bbox 那么大的一块，与 whiten_regions.py 结尾的
 * `final[y1:y2, x1:x2] = erased[...]` 同一语义：泛洪在框外干了什么都丢掉，一次
 * 泄漏最多弄脏自己这一格，永远伤不到气泡轮廓或隔壁框。
 *
 * 两处共用这一份计算是要紧的：**「AI 看到的擦除效果」必须等于「用户最后看到的
 * 擦除效果」**，否则擦除判定（见 AppConfig.enableEraseJudgedFreeze）就没有意义。
 */
export const erasedPatchRect = (
  roi: PxRect,
  crop: PxRect
): { srcX: number; srcY: number; srcW: number; srcH: number; offX: number; offY: number } => {
  const dx = Math.round(crop.x - roi.x);
  const dy = Math.round(crop.y - roi.y);
  const srcX = Math.max(0, dx);
  const srcY = Math.max(0, dy);
  return {
    srcX,
    srcY,
    srcW: Math.max(0, Math.min(crop.w, roi.w - srcX)),
    srcH: Math.max(0, Math.min(crop.h, roi.h - srcY)),
    // ROI 一般包住 crop（见 resolveEraseRect），所以这两个几乎总是 0；只有当框压在
    // 图片边上、ROI 被 clamp 回来时才非 0。
    offX: Math.max(0, -dx),
    offY: Math.max(0, -dy),
  };
};

/** 一格的擦除输入：ROI 尺寸、已就地擦净的 canvas + 这次量到的取色统计。 */
export interface ErasedRoi {
  /** ROI 尺寸的干净底图（就是传进来那张 canvas，就地改过）。 */
  canvas: HTMLCanvasElement;
  roi: PxRect;
  /** 取色统计；擦除算法本身没找到文字、或后端没回带头时为 undefined。 */
  stats?: EraseStats;
  /** 这一趟真的擦成了吗。false = 请求失败 / 超时 / 被「中断擦除」闸门拦下 ——
   *  canvas 里还是原文像素，调用方绝不能把它当擦除底图缓存下来。 */
  ok: boolean;
}

/** base64 PNG → ImageBitmap（文字掩码解码）。失败返回 null，调用方走无掩码路径。 */
export const maskBitmap = async (pngBase64: string): Promise<ImageBitmap | null> => {
  try {
    const bin = atob(pngBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  } catch {
    return null;
  }
};

/** 擦除 ROI 的输入：ROI 尺寸的画布 + 对齐到 ROI 坐标系的两份掩码。 */
interface EraseInput {
  canvas: HTMLCanvasElement;
  roi: PxRect;
  /** 擦除用掩码（只由「文字掩码精准擦除」决定；关着就绝不发）。 */
  maskPng?: string;
  /** 取色专用掩码（自动取色要它，但它绝不参与擦除）。 */
  inkMaskPng?: string;
}

/** 擦除模式：被气泡框包住的文字按「泡内」处理，否则看检测类别。 */
const eraseKindOf = (
  region: Region,
  contextBubbles: Region[] | undefined,
  imgW: number,
  imgH: number
): EraseKind =>
  findCoveringBubbleBox(region, contextBubbles, imgW, imgH)
    ? 'bubble'
    : region.detectedClass === 'text_free' ? 'free' : 'bubble';

/**
 * 裁出擦除 ROI（气泡 ∪ 文本框 + 边距）并把框上的文字掩码对齐到 ROI 坐标系。
 * 真正擦除与 dry-run 判据共用这一份准备逻辑，保证两者看到的是同一张图。
 */
const prepareEraseRoi = async (
  source: CanvasImageSource,
  region: Region,
  options: {
    imgW: number;
    imgH: number;
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    useTextMask?: boolean;
    wantInk?: boolean;
    /** 整块擦除（FLUX 那一路恒定如此）：掩码 = 框 bbox 整格。 */
    wholeBox?: boolean;
    /** ROI 外扩的上下文像素数。省略 = ERASE_EXPAND_PX（LaMa 用 LAMA_CONTEXT_PX）。 */
    expandPx?: number;
  }
): Promise<EraseInput> => {
  const { imgW, imgH, contextBubbles, pythonBackendUrl,
    useTextMask = false, wantInk = false, wholeBox = false, expandPx } = options;
  // Erase on the enlarged ROI (bubble ∪ text box + margin), not on the bare
  // text box — see resolveEraseRect.
  const roi = resolveEraseRect(region, contextBubbles, imgW, imgH, expandPx);
  const canvas = document.createElement('canvas');
  canvas.width = roi.w;
  canvas.height = roi.h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.drawImage(source, roi.x, roi.y, roi.w, roi.h, 0, 0, roi.w, roi.h);

  // 掩码要分清两种用途，绝不能混：
  //  - maskPng    擦除用：CTD 掩码（只在「文字掩码精准擦除」开着时）**并上**手动
  //               涂抹掩码（Region.manualEraseMask，不受那个开关约束 —— 关着时
  //               手动涂的像素照样要擦）；
  //  - inkMaskPng 取色用，自动取色需要模型轮廓圈笔画，但**不参与擦除**。
  // 内容都是「整页百分比坐标的掩码 PNG」，画进 ROI 坐标系时由 drawImage 的自动
  // 缩放消化检测图 / 涂抹画布与原图的分辨率差。
  let maskPng: string | undefined;
  let inkMaskPng: string | undefined;
  const eraseMask = useTextMask ? region.textMask : undefined;
  // 整块擦除时取色掩码照发：CTD 圈的是笔画，仍能量准墨色；而擦除掩码是整格，
  // 绝不能当取色域（整格里大半是底色）—— 后端靠 full_box 标记挡住这一手。
  const inkMask = wantInk && (wholeBox || !useTextMask) ? region.textMask : undefined;
  const manualMask = region.manualEraseMask;

  /** 把若干份页锚定掩码画进同一张 ROI 尺寸画布（白=文字，叠画即并集）。 */
  const alignMasks = async (sources: RegionTextMask[]): Promise<string | undefined> => {
    if (!sources.length || !pythonBackendUrl) return undefined;
    try {
      const mcanvas = document.createElement('canvas');
      mcanvas.width = roi.w;
      mcanvas.height = roi.h;
      const mctx = mcanvas.getContext('2d');
      if (!mctx) return undefined;
      // 黑底：后端按灰度 >127 认文字，透明底在灰度化之后同样归零，但显式铺黑
      // 免得只有手动掩码（可能带 alpha）时整张图的取值依赖解码器的 alpha 处理。
      mctx.fillStyle = '#000';
      mctx.fillRect(0, 0, roi.w, roi.h);
      for (const src of sources) {
        const bmp = await maskBitmap(src.png);
        if (!bmp) continue;
        mctx.drawImage(
          bmp,
          (src.rect.x / 100) * imgW - roi.x,
          (src.rect.y / 100) * imgH - roi.y,
          Math.max(1, (src.rect.w / 100) * imgW),
          Math.max(1, (src.rect.h / 100) * imgH)
        );
        bmp.close();
      }
      return mcanvas.toDataURL('image/png').split(',')[1] || undefined;
    } catch (e) {
      // 掩码对不上就算了：擦除照走洞检测，别让增强功能把主流程绊倒。
      console.warn('text mask alignment failed, erasing without it', e);
      return undefined;
    }
  };

  /**
   * 「整块擦除」的掩码：框 bbox（= 贴回窗口，见 erasedPatchRect）在 ROI 坐标系里
   * 的那一整块全白，其余全黑。框内每个像素都算「要擦」，所以掩码漏字这一类问题
   * 不存在；代价是框内的网点 / 插画 / 描边会被换成模型幻觉。
   */
  const fullBoxMaskPng = (): string | undefined => {
    if (!pythonBackendUrl) return undefined;
    const mcanvas = document.createElement('canvas');
    mcanvas.width = roi.w;
    mcanvas.height = roi.h;
    const mctx = mcanvas.getContext('2d');
    if (!mctx) return undefined;
    mctx.fillStyle = '#000';
    mctx.fillRect(0, 0, roi.w, roi.h);
    const patch = erasedPatchRect(roi, {
      x: (region.x / 100) * imgW,
      y: (region.y / 100) * imgH,
      w: Math.max(1, Math.round((region.width / 100) * imgW)),
      h: Math.max(1, Math.round((region.height / 100) * imgH)),
    });
    mctx.fillStyle = '#fff';
    mctx.fillRect(patch.srcX, patch.srcY, patch.srcW, patch.srcH);
    return mcanvas.toDataURL('image/png').split(',')[1] || undefined;
  };

  maskPng = wholeBox
    ? fullBoxMaskPng()
    : await alignMasks([eraseMask, manualMask].filter((m): m is RegionTextMask => !!m));
  inkMaskPng = inkMask ? await alignMasks([inkMask]) : undefined;
  return { canvas, roi, maskPng, inkMaskPng };
};

/**
 * 擦掉一格的原文：在放大 ROI 上跑后端 `/erase`（不可用则回落本地算法），就地改
 * canvas。
 *
 * 合成器（外面还包一层缓存）与「翻译前预擦除整页」共用这一份 —— 几何
 * （resolveEraseRect）、kind 判定、dilate / inpaint_radius 参数、算法本身全在这里，
 * 两处不可能各说各话。
 */
export const eraseRegionRoi = async (
  source: CanvasImageSource,
  region: Region,
  options: {
    imgW: number;
    imgH: number;
    /** 被气泡框包住的文字按「泡内」处理（见 findCoveringBubbleBox）。 */
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    /** **擦除**是否使用文字掩码，只由「文字掩码精准擦除」（detectionTextMask）
     *  决定。关着时即使框上存着检测阶段的掩码也绝不作为擦除掩码发给后端，
     *  擦除完全走洞检测；自动取色要的那份掩码走 `wantInk` / `ink_mask`，
     *  两者互不影响。默认 false。 */
    useTextMask?: boolean;
    /** 这一趟想要墨色：有掩码（mask / ink_mask）时后端顺手量出来带回去，没有就
     *  只做擦除。**不许诺**后端替你补做模型推理 —— 那要 measureOnly。 */
    wantInk?: boolean;
    /** 这一趟只为取色（丢弃画面）：允许后端在没有掩码时自跑 comic-text-detector
     *  补一份（实测 2.4s/次，与 ROI 大小无关）。只有后台补色用它，普通擦除绝不
     *  能带 —— 否则每次擦除凭空多两秒多。见 server/app.py 的 /erase。 */
    measureOnly?: boolean;
    /** 擦除引擎：'local'（默认）| 'flux' | 'hybrid' | 'lama'。见 AppConfig.eraseEngine。 */
    engine?: EraseEngine;
    /** 无 CUDA 时仍用 CPU 跑 FLUX。见 AppConfig.fluxAllowCpu。 */
    allowCpu?: boolean;
    /** FLUX 画布边长（见 AppConfig.fluxCanvas）。省略 = 512。仅 FLUX 那一路用。 */
    fluxCanvas?: number;
  }
): Promise<ErasedRoi> => {
  const { imgW, imgH, contextBubbles, pythonBackendUrl,
    useTextMask = false, wantInk = false, measureOnly = false,
    engine = 'local', allowCpu = false, fluxCanvas } = options;
  // 被气泡框包住的文字一律按「泡内文字」处理：它的底色就是那层泡底，而 free
  // 模式会把整块泡底也当成「文字」擦掉（实测整块泡底被抹平、白字反而留下）——
  // 检测把锯齿状/异形气泡里的文字标成 text_free 时就会走到那一步。
  const kind = eraseKindOf(region, contextBubbles, imgW, imgH);

  // 「混合」引擎：先跑一次 dry-run 判据（只看底色泛洪，与掩码无关），复杂背景交给
  // FLUX、平底留给本地。判不出来（后端离线 / 老后端）按平底处理。整页擦除的掩码
  // 规划用的是同一份判据（assessHybridRoute），两边不会各判各的。
  let effective: 'local' | 'flux' | 'lama' =
    engine === 'flux' ? 'flux' : engine === 'lama' ? 'lama' : 'local';
  if (engine === 'hybrid') {
    const verdict = await assessHybridRoute(source, region, {
      imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask,
    });
    if (verdict?.verdict === 'complex') effective = 'flux';
  }
  // 整块擦除是 FLUX 那一路的固定行为：不用掩码圈字，框 bbox 整格都算「要擦」。
  // 本地 / LaMa 永远走掩码（LaMa 只重画掩码里的文字）。
  const wholeBox = effective === 'flux';
  const expandPx = effective === 'lama' ? LAMA_CONTEXT_PX : ERASE_EXPAND_PX;

  const prepared = await prepareEraseRoi(source, region, {
    imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask, wantInk, wholeBox, expandPx,
  });
  const outcome = await eraseTextInCanvasAuto(prepared.canvas, pythonBackendUrl, kind, {
    kind,
    dilate: ERASE_DILATE,
    inpaintRadius: ERASE_INPAINT_RADIUS,
    maskPng: prepared.maskPng,
    inkMaskPng: prepared.inkMaskPng,
    wantInk,
    measureOnly,
    engine: effective,
    allowCpu,
    wholeBox,
    canvas: fluxCanvas,
  });
  // 混合引擎的 FLUX 那一路失败（没有 CUDA / 模型缺失 / 超时）时回落本地擦除 ——
  // 否则没有独显的机器上「混合」会把复杂框全部擦失败。被「中断擦除」闸门拦下的
  // 不回落：用户明确说了别擦。
  if (engine === 'hybrid' && effective === 'flux' && !outcome.ok && !outcome.aborted) {
    const localPrepared = await prepareEraseRoi(source, region, {
      imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask, wantInk, wholeBox: false,
    });
    const localOutcome = await eraseTextInCanvasAuto(localPrepared.canvas, pythonBackendUrl, kind, {
      kind,
      dilate: ERASE_DILATE,
      inpaintRadius: ERASE_INPAINT_RADIUS,
      maskPng: localPrepared.maskPng,
      inkMaskPng: localPrepared.inkMaskPng,
      wantInk,
      measureOnly,
      engine: 'local',
      allowCpu,
      wholeBox: false,
    });
    return { canvas: localPrepared.canvas, roi: localPrepared.roi, stats: localOutcome.stats, ok: localOutcome.ok };
  }
  return { canvas: prepared.canvas, roi: prepared.roi, stats: outcome.stats, ok: outcome.ok };
};

/**
 * 「本地擦除能不能把这一格擦干净」的判据 —— 翻译落库时用它决定这一格是
 * 「擦除 + 嵌字」还是「冻结等 AI 重绘」。
 *
 * 走的是后端 `/erase?dry_run=1`：同一套底色泛洪 + 洞检测，但不 inpaint（那是最
 * 贵的一步），所以判据与实际擦除效果同源、又几乎不花时间。
 *
 * 后端不在线 / 判不出来时返回 null，调用方按「判不出来」处理（照常擦除嵌字），
 * 绝不因为一个增强功能把翻译主流程绊倒。
 */
export const assessRegionErase = async (
  source: CanvasImageSource,
  region: Region,
  options: {
    imgW: number;
    imgH: number;
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    useTextMask?: boolean;
  }
): Promise<EraseAssessment | null> => {
  if (!options.pythonBackendUrl) return null;
  const { imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask = false } = options;
  const kind = eraseKindOf(region, contextBubbles, imgW, imgH);
  const { canvas, maskPng } = await prepareEraseRoi(source, region, {
    imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask, wantInk: false,
  });
  return assessEraseViaBackend(canvas, pythonBackendUrl, kind, { maskPng });
};

/**
 * 「混合」引擎的路由判据：这一格交给 FLUX（complex）还是本地（flat）。
 *
 * 逐框擦除（eraseRegionRoi）与「整页擦除」的掩码规划（useMangaEditor 的
 * ensurePageErased）**共用这一份** —— 两边判得不一样，要么平底框被整页结果顶掉
 * 路由（拿到 FLUX 的软结果），要么复杂框被漏在整页掩码外。
 *
 * 判不出来（后端离线 / 老后端）返回 null，调用方按平底处理（走本地）。
 */
export const assessHybridRoute = async (
  source: CanvasImageSource,
  region: Region,
  options: {
    imgW: number;
    imgH: number;
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    useTextMask?: boolean;
  }
): Promise<EraseAssessment | null> => {
  if (!options.pythonBackendUrl) return null;
  const { imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask = false } = options;
  const kind = eraseKindOf(region, contextBubbles, imgW, imgH);
  const probe = await prepareEraseRoi(source, region, {
    imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask, wantInk: false, wholeBox: false,
  });
  return assessEraseViaBackend(probe.canvas, pythonBackendUrl, kind, {});
};

/** 只量墨色、不改画面：给「检测没给色、也没走过擦除」的框做后台补色。
 *  复用 eraseRegionRoi 的 ROI / 掩码对齐逻辑，结果 canvas 直接丢弃。
 *  后端不在线或量不出来时返回 undefined，调用方保持黑字白边。
 *
 *  measureOnly: 这一路是唯一允许后端「没有掩码就自己补跑 CTD」的入口（手画框 /
 *  旧会话的框）。它慢（2.4s/次），所以只在后台跑、而且同一个几何只跑一次
 *  （useMangaEditor 的 inkFetchRef），绝不阻塞首帧合成。 */
export const measureRegionInk = async (
  source: CanvasImageSource,
  region: Region,
  options: {
    imgW: number;
    imgH: number;
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    useTextMask?: boolean;
  }
): Promise<string | undefined> => {
  if (!options.pythonBackendUrl) return undefined;
  const { stats } = await eraseRegionRoi(source, region, {
    ...options,
    wantInk: true,
    measureOnly: true,
  });
  return stats?.textColor;
};

/**
 * 翻译前的预擦除：把给定的几格原文擦掉，产出一张「干净整页」canvas（尺寸与 source
 * 一致），交给翻译调用当第二张对照图。
 *
 * 单框失败只跳过那一格、保留它的原文像素：这张图是给模型看的证据，宁可留一处没擦
 * 的原文，也不能让整张图作废。
 *
 * 每格的 ROI 都从**原始 source** 取，不是从已经擦过一半的整页上取 —— 与合成器一致
 * （合成器每一格都从 base 重建），免得相邻框的 ROI 重叠时结果互相污染。
 *
 * 刻意**不回报任何「擦得干不干净」的量化结论**：判定完全交给看图的那个模型（见
 * AppConfig.enableEraseJudgedFreeze），本地不否决。
 */
export const buildErasedPageCanvas = async (
  source: HTMLImageElement | HTMLCanvasElement,
  regions: Region[],
  options: {
    imgW: number;
    imgH: number;
    contextBubbles?: Region[];
    pythonBackendUrl?: string;
    /** 同时在跑几格的擦除：后端 /erase 是网络往返，串行会明显拖慢整页。 */
    concurrency?: number;
    /** 用户点了停止就不要再往下排新任务（在途的请求拦不住，见 textErase）。 */
    signal?: AbortSignal;
    /** 「文字掩码精准擦除」开关，透传给 eraseRegionRoi（关闭 = 不用掩码）。 */
    useTextMask?: boolean;
    /** 擦除引擎，透传给 eraseRegionRoi。 */
    engine?: EraseEngine;
    /** 无 CUDA 时仍用 CPU 跑 FLUX，透传给 eraseRegionRoi。 */
    allowCpu?: boolean;
    /** FLUX 画布边长，透传给 eraseRegionRoi。 */
    fluxCanvas?: number;
  }
): Promise<HTMLCanvasElement> => {
  const { imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask = false,
    concurrency = 4, signal, engine = 'local', allowCpu = false, fluxCanvas } = options;
  const canvas = document.createElement('canvas');
  canvas.width = imgW;
  canvas.height = imgH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.drawImage(source, 0, 0, imgW, imgH);

  const eraseOne = async (region: Region): Promise<void> => {
    try {
      const erased = await eraseRegionRoi(source, region, { imgW, imgH, contextBubbles, pythonBackendUrl, useTextMask, engine, allowCpu, fluxCanvas });
      // 没擦成（失败 / 超时 / 被中断）：保留原文像素，这张图只是给模型看的对照图。
      if (!erased.ok) return;
      const cropX = (region.x / 100) * imgW;
      const cropY = (region.y / 100) * imgH;
      const patch = erasedPatchRect(erased.roi, {
        x: cropX,
        y: cropY,
        w: Math.max(1, Math.round((region.width / 100) * imgW)),
        h: Math.max(1, Math.round((region.height / 100) * imgH)),
      });
      if (patch.srcW > 0 && patch.srcH > 0) {
        ctx.drawImage(
          erased.canvas,
          patch.srcX, patch.srcY, patch.srcW, patch.srcH,
          cropX + patch.offX, cropY + patch.offY, patch.srcW, patch.srcH
        );
      }
    } catch (e) {
      // 这一格擦不动：保留原文像素 —— 模型在对照图上自己看得出来。
      console.warn('预擦除失败，该框保留原文', region.id, e);
    }
  };

  await runWithConcurrency(regions, concurrency, eraseOne, signal ?? new AbortController().signal);
  return canvas;
};

/** 整页擦除的结果：与源图**同尺寸**的干净整页 + 缓存键。 */
export interface PageEraseResult {
  canvas: HTMLCanvasElement;
  key: string;
  /**
   * 「整页只擦框内」时，这一次的方块掩码盖住了哪些擦除矩形（源图像素坐标）。
   * undefined = 无掩码整页：整页都被重画过，任意几何都有效。
   */
  covered?: PxRect[];
  /**
   * 这一次整页**是替哪些框跑的**（混合引擎：只有 dry-run 判成 complex 的框）。
   * 不在名单里的框一律逐框擦 —— 掩码里没有它，而且它多半是平底框，该走本地。
   * undefined = 纯 FLUX：凡是盖住的框都可以裁。
   */
  pageRegionIds?: Set<string>;
}

/**
 * 一格怎么取整页底图（见 compositeRegionPatch 的 `opts.ensurePageBase`）。
 *  - `page`      这一格从整页结果里裁；
 *  - `uncovered` 整页结果的方块掩码里没有这一格当前的擦除矩形（框被拖动 / 新增 /
 *                解冻）—— 那块根本没被重画，裁出来是原文，绝不能当擦除底图，
 *                退回逐框擦这一格；
 *  - `null`      整页没跑成（失败 / 超时 / 被中断），这一格按「没擦成」处理。
 */
export type PageBaseResult =
  | { kind: 'page'; key: string; canvas: HTMLCanvasElement }
  | { kind: 'uncovered' };

/**
 * 整页方块掩码盖没盖住这一格**当前**的擦除矩形。
 *
 * 掩码是各框矩形的并集，所以判据是「这一格的擦除矩形整个落在其中一块里」。
 * 刻意保守：落在两块拼起来的区域里也算没盖住 —— 那只是多擦一次这一格，
 * 而误判成盖住会把没重画过的原文当擦除底图（原文 + 译文叠字）。
 */
export const pageMaskCovers = (
  covered: PxRect[],
  region: Region,
  contextBubbles: Region[] | undefined,
  imgW: number,
  imgH: number
): boolean => {
  const r = resolveEraseRect(region, contextBubbles, imgW, imgH);
  return covered.some(c =>
    r.x >= c.x && r.y >= c.y && r.x + r.w <= c.x + c.w && r.y + r.h <= c.y + c.h);
};

/** 整页擦除结果的缓存键：只跟「这一页的像素从哪来」有关 —— 无掩码结果与几何 /
 *  掩码都无关，放进去只会白白失效。方块掩码模式只记一个开关位：框变了不换键
 *  （换键 = 每次拖框都重跑整页），而是靠 PageEraseResult.covered 逐格判有没有盖住。
 *  引擎与「框外涂白」也要进键：混合的掩码只含复杂框，涂白改的是输入图，都不能互相冒充。 */
export const pageEraseKey = (
  imageId: string,
  appliedAsOriginal: boolean | undefined,
  previewUrl: string | undefined,
  fluxCanvas = 512,
  boxMask = false,
  engine: EraseEngine = 'flux',
  whiteOutside = false,
  keepRing = 0
): string => `${imageId}|${appliedAsOriginal ? 'applied' : 'src'}|${previewUrl ?? ''}|c${fluxCanvas}${boxMask ? '|b1' : ''}${engine === 'hybrid' ? '|h1' : ''}${whiteOutside ? '|w1' : ''}${keepRing > 0 ? `|r${keepRing}` : ''}`;

/**
 * 「整页擦除」（AppConfig.eraseWholePage）：把整张图交给 FLUX 擦一遍。输入图与掩码
 * 各有两个开关，组合起来决定模型看得见什么、要重画哪儿：
 *
 *  - `boxMask`（AppConfig.eraseWholePageBoxes，进阶选项，默认关）：掩码 = `boxRects`
 *    整块涂白的并集，模型只重画框内，框外一律保留原像素（见 flux_erase.erase_roi 的
 *    merged）。后端靠 full_box=1 直接采用这张掩码，不再与泛洪洞检测取并集（否则框外
 *    的字会被拉进掩码）。关掉 = **不传掩码**，整张输入都交给模型重画（模型始终以原图
 *    latent 为条件，看得见原图、自己把字擦掉；实测比带掩码干净得多）。贴回只取框
 *    bbox，所以这一档对最终画面基本没有可见影响，开着 `whiteOutside` 时尤其如此。
 *  - `whiteOutside`（AppConfig.eraseWholePageWhiteOutside）：**输入图**在 `boxRects`
 *    之外整片涂白，只保留框内的原图图案。模型因此看不到框外的画面，也没有背景可抄，
 *    白底对话框不会被它填成背景；代价是自由文字 / 网点背景没有参考，模型只会涂白。
 *
 * 返回与 source 同尺寸的干净整页；调用方只取框 bbox 那一块当擦除底图，框外保留
 * 原图（见 compositeRegionPatch 的 `opts.ensurePageBase`）。只要用了 boxRects（掩码
 * 或涂白），结果就只在 `covered` 盖住的矩形里有信息 —— 框被拖动后新位置不在里面，
 * 那一格必须重擦。
 *
 * 喂法固定为「整页缩放」：整页缩进 FLUX 画布一次跑完（默认 512，约 5 秒/页；档位见
 * AppConfig.fluxCanvas），代价是画布比页面小的时候框内是放大回来的，会发软。
 *
 * 请求失败 / 被「中断擦除」闸门拦下 → 返回 null，**绝不留半张**。
 */
export const erasePageCanvas = async (
  source: HTMLImageElement | HTMLCanvasElement,
  options: {
    imageId: string;
    appliedAsOriginal?: boolean;
    previewUrl?: string;
    pythonBackendUrl?: string;
    allowCpu?: boolean;
    /** FLUX 画布边长（见 AppConfig.fluxCanvas）。省略 = 512。 */
    fluxCanvas?: number;
    /**
     * 参与本次整页的框的擦除矩形（**源图像素坐标**，一般是 resolveEraseRect）。
     * `boxMask` / `whiteOutside` 任一打开时必填。
     */
    boxRects?: PxRect[];
    /** 掩码是否用 `boxRects` 整块涂白（false = 不传掩码，整页重画）。 */
    boxMask?: boolean;
    /** 输入图在 `boxRects` 之外涂白，只保留框内原图。 */
    whiteOutside?: boolean;
    /**
     * 框外保留多少 px 原图（AppConfig.eraseWholePageKeepRing，0~64，默认 0）。
     * 只在 `whiteOutside` 下有意义：**保留区**比掩码矩形外扩这么多 px，掩码不动 ——
     * 那一圈是模型看得见的已知上下文（气泡 / 对话框的轮廓靠它才认得出来），扩掩码
     * 则模型看不见，等于白扩。0 = 和以前一样，框外一个像素原图都不留。
     */
    keepRing?: number;
    /** 这次整页是替哪些框跑的（混合引擎：只有判成 complex 的框）。省略 = 纯 FLUX。 */
    boxRegionIds?: string[];
    /** 发起这次整页的引擎，只用于缓存键（混合与纯 FLUX 的掩码范围不同）。 */
    engine?: EraseEngine;
  }
): Promise<PageEraseResult | null> => {
  const { imageId, appliedAsOriginal, previewUrl, pythonBackendUrl, allowCpu = false,
    fluxCanvas = 512, boxRects, boxMask = false, whiteOutside = false, keepRing = 0,
    boxRegionIds, engine = 'flux' } = options;
  if (!pythonBackendUrl) return null;
  // 用了框矩形却一个框都没有：没什么可擦的，别白发一次整页请求。
  if ((boxMask || whiteOutside) && (!boxRects || boxRects.length === 0)) return null;

  const srcW = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const srcH = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (srcW < 4 || srcH < 4) return null;

  // 工作分辨率封顶 PREVIEW_MAX_PX：「应用为原图」后的 preview 可能是原尺寸拼接图，
  // 不压一道会撞后端 MAX_CONTENT_LENGTH（16MB → 413）。
  const scale = Math.min(1, PREVIEW_MAX_PX / Math.max(srcW, srcH));
  const workW = Math.max(4, Math.round(srcW * scale));
  const workH = Math.max(4, Math.round(srcH * scale));
  const work = document.createElement('canvas');
  work.width = workW;
  work.height = workH;
  const wctx = work.getContext('2d');
  if (!wctx) return null;
  if (whiteOutside && boxRects) {
    // 框外整片涂白，框内逐块把原图搬进来（不用 evenodd 填充：框会互相重叠，重叠处
    // 会被奇偶规则涂掉）。keepRing > 0 时保留区比掩码矩形外扩这么多 px（掩码不动）。
    wctx.fillStyle = '#fff';
    wctx.fillRect(0, 0, workW, workH);
    const k = Math.max(0, Math.round(keepRing));
    for (const r of boxRects) {
      const x = Math.max(0, r.x - k);
      const y = Math.max(0, r.y - k);
      const w = Math.min(srcW, r.x + r.w + k) - x;
      const h = Math.min(srcH, r.y + r.h + k) - y;
      if (w <= 0 || h <= 0) continue;
      wctx.drawImage(source, x, y, w, h, x * scale, y * scale, w * scale, h * scale);
    }
  } else {
    wctx.drawImage(source, 0, 0, workW, workH);
  }

  // 方块掩码必须与送去的图**同尺寸**（后端校验 shape），所以按工作分辨率画。
  let maskPng: string | undefined;
  if (boxMask && boxRects) {
    const mcanvas = document.createElement('canvas');
    mcanvas.width = workW;
    mcanvas.height = workH;
    const mctx = mcanvas.getContext('2d');
    if (!mctx) return null;
    mctx.fillStyle = '#fff';
    for (const r of boxRects) {
      mctx.fillRect(r.x * scale, r.y * scale, r.w * scale, r.h * scale);
    }
    maskPng = mcanvas.toDataURL('image/png').split(',')[1] || undefined;
    if (!maskPng) return null;
  }

  // 单次请求：整页缩进 FLUX 画布一次跑完。超时跟着画布档位放大（见 fluxTimeoutMs）；
  // 中断闸门在 eraseTextInCanvasViaBackend 里生效。
  // 涂白模式下掩码**不膨胀**（flux_dilate=0）：膨胀会把保留圈最里面那 ~8px 划进重画区，
  // 模型看不见，等于把 keepRing 吃掉；不涂白时照旧用后端默认的 17。
  const res = await eraseTextInCanvasViaBackend(
    work, pythonBackendUrl, 'bubble',
    maskPng
      ? { engine: 'flux', maskPng, wholeBox: true, allowCpu, canvas: fluxCanvas,
          fluxDilate: whiteOutside ? 0 : undefined }
      : { engine: 'flux', noMask: true, allowCpu, canvas: fluxCanvas,
          fluxDilate: whiteOutside ? 0 : undefined },
    fluxTimeoutMs(fluxCanvas, allowCpu)
  );
  if (!res.ok) return null;

  // 回到源图尺寸：合成器的贴回数学按 source 的像素空间算。
  const out = document.createElement('canvas');
  out.width = srcW;
  out.height = srcH;
  const octx = out.getContext('2d');
  if (!octx) return null;
  octx.drawImage(work, 0, 0, srcW, srcH);
  // 键只跟「这一页的像素从哪来」有关（见 pageEraseKey）；掩码 / 涂白盖住的范围单列
  // 在 covered 里，逐格判「有没有盖住」（见 pageMaskCovers）。
  return {
    canvas: out,
    key: pageEraseKey(imageId, appliedAsOriginal, previewUrl, fluxCanvas, boxMask, engine, whiteOutside, whiteOutside ? keepRing : 0),
    covered: (boxMask || whiteOutside) ? boxRects : undefined,
    pageRegionIds: boxRegionIds ? new Set(boxRegionIds) : undefined,
  };
};

/** Effective text to typeset for a region. Frozen regions (translation held
 *  back) render the untouched original — their translation stays in
 *  editorFrozenText and never reaches the compositor. */
export const getRegionEditorText = (region: Region): string =>
  region.editorText ?? '';

/**
 * AI「擦除」产物的干净底图 URL —— 编辑器每次重建贴图都从它出发。
 *
 * 不能直接用 processedImageUrl：合成器一跑，它就成了"底图 + 文字"的成品，再拿
 * 它当底图会把上一版文字烤进画面（改字 / 拖框 → 满屏重影）。所以管线落盘时另存
 * 一份独立 URL（Region.aiEraseBaseUrl）。老会话没有这个字段时退回：只有还没被
 * 编辑器合成过的贴图才是干净底图。
 */
export const eraseBaseUrlOf = (r: Region): string | undefined =>
  r.aiEraseBaseUrl ?? (r.editorComposited ? undefined : r.processedImageUrl);

/** 叠放次序调整方向：'up'/'down' = 挪一层（盖到相邻贴图之上 / 被其盖住），
 *  'top'/'bottom' = 直接挪到最上层 / 最下层。 */
export type LayerDirection = 'up' | 'down' | 'top' | 'bottom';

/**
 * 叠放次序（谁盖谁）= regions 数组的下标：下标越大越靠上。
 *
 * 编辑画布按 `image.regions.map()` 的 DOM 顺序叠贴图，拼接 stitchImage 也按同一
 * 个顺序 drawImage —— 所以"上一层"就是往后挪一位。新建的框 append 在末尾，于是
 * 老框天然被新框盖住（看起来像"按时间顺序"，其实是数组顺序）。
 *
 * 'top'/'bottom' 是"一键到顶 / 到底"：把该框直接挪到数组末尾 / 开头。
 *
 * 返回原数组（同一引用）表示没动（已经在该去的位置）—— 调用方据此跳过一次
 * 无意义的 updateImage。
 */
export const moveRegionLayer = (
  regions: Region[],
  regionId: string,
  dir: LayerDirection
): Region[] => {
  const i = regions.findIndex(r => r.id === regionId);
  if (i < 0) return regions;
  // 目标下标：up 往后挪一位（更靠上），down 往前；top/bottom 取两端。
  const j = dir === 'up' ? i + 1
    : dir === 'down' ? i - 1
    : dir === 'top' ? regions.length - 1
    : 0;
  // 目标越界或原地不动（已是最上 / 最下）：不产生新数组。
  if (j === i || j < 0 || j >= regions.length) return regions;
  // 先摘出再插到目标下标 —— 对"挪一层"等价于与相邻项交换，对"到顶/到底"即搬到端点。
  const next = [...regions];
  const [moved] = next.splice(i, 1);
  next.splice(j, 0, moved);
  return next;
};

/**
 * 多选版的叠放次序：把整组框一起搬到最上 / 最下，**组内相对次序不变**。
 *
 * 只提供 top/bottom，不提供 up/down：一组框的"上移一层"没有唯一解（组内每个框
 * 的邻居都在动，结果取决于处理顺序），而"整组置顶 / 置底"语义明确 —— 这也正是
 * 选中一堆框时真正想要的操作。单框的 ⤒↑↓⤓ 仍走 moveRegionLayer。
 *
 * 返回原数组（同一引用）= 没动（组本来就在那一端，或被整页选中、没有参照物），
 * 调用方据此跳过无意义的 updateImage。
 */
export const moveRegionsLayer = (
  regions: Region[],
  regionIds: string[],
  dir: 'top' | 'bottom'
): Region[] => {
  const ids = new Set(regionIds);
  const picked = regions.filter(r => ids.has(r.id));
  const rest = regions.filter(r => !ids.has(r.id));
  // 一个都没命中，或整页都被选中（没有可挪动的参照物）：不动。
  if (picked.length === 0 || rest.length === 0) return regions;
  const next = dir === 'top' ? [...rest, ...picked] : [...picked, ...rest];
  return next.every((r, i) => r === regions[i]) ? regions : next;
};

/**
 * The completed, AI-redrawn bubble whose box contains `region`'s centre
 * (closest centre wins). Used by the aiBubbleBase flow: after a whole-bubble
 * redraw the editor typesets the contained text regions ON TOP of this
 * bubble's patch instead of the original pixels.
 */
export const findCoveringCompletedBubble = (
  regions: Region[],
  region: Region
): Region | undefined => {
  const cx = region.x + region.width / 2;
  const cy = region.y + region.height / 2;
  let best: Region | undefined;
  let bestDist = Infinity;
  for (const b of regions) {
    if (b.id === region.id || b.detectedClass !== 'bubble') continue;
    if (b.status !== 'completed' || !b.processedImageUrl) continue;
    const bx = b.anchorX ?? b.x;
    const by = b.anchorY ?? b.y;
    const bw = b.anchorWidth ?? b.width;
    const bh = b.anchorHeight ?? b.height;
    if (cx < bx || cx > bx + bw || cy < by || cy > by + bh) continue;
    const d = ((bx + bw / 2) - cx) ** 2 + ((by + bh / 2) - cy) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = b;
    }
  }
  return best;
};

/**
 * The `text_bubble` regions that sit inside `bubble`'s box (centre containment,
 * measurements taken from the bubble's anchor box when it has one — the anchor
 * is the geometry its patch was generated from). Shared by the editor's
 * bubble ⇄ text status sync and reset, so they agree on what "inside" means.
 */
export const findContainedTextRegions = (
  regions: readonly Region[],
  bubble: Region
): Region[] => {
  if (bubble.detectedClass !== 'bubble') return [];
  const bx = bubble.anchorX ?? bubble.x;
  const by = bubble.anchorY ?? bubble.y;
  const bw = bubble.anchorWidth ?? bubble.width;
  const bh = bubble.anchorHeight ?? bubble.height;
  const out: Region[] = [];
  for (const r of regions) {
    if (r.id === bubble.id || r.source !== 'auto' || r.detectedClass !== 'text_bubble') continue;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    if (cx >= bx && cx <= bx + bw && cy >= by && cy <= by + bh) out.push(r);
  }
  return out;
};

/**
 * 气泡框 ⇄ 文字框共享完成状态 —— the editor typesets `text_bubble`, while a
 * surviving `bubble` outline is a context-only marker for the same artwork, so
 * their `status` fields used to disagree: a bubble read 未完成 while the text
 * box inside it was already typeset. The bubble therefore now DERIVES its
 * completion from its children: 'completed' only when EVERY contained
 * `text_bubble` is completed ("全部完成才算完成"), back to 'pending' when one is
 * reset.
 *
 * Deliberately conservative in three places:
 *  - a bubble holding NO detected text box is left untouched (nothing to share
 *    a state with);
 *  - a 'processing' bubble belongs to an in-flight run and is never touched;
 *  - a revert only applies to a DERIVED completion (no processedImageUrl of its
 *    own). A bubble carrying its real AI patch is never downgraded by a later
 *    text edit — that patch is what the result view renders.
 * A 'failed' bubble whose children all complete is promoted to 'completed'
 * (its retryCount / errorHistory survive for the diagnostics badge).
 *
 * Returns a NEW array only when at least one status actually changed, else null
 * — callers use that to keep the image object identity and avoid a re-render.
 */
export const syncBubbleStatuses = (regions: readonly Region[]): Region[] | null => {
  let next: Region[] | null = null;
  for (let i = 0; i < regions.length; i++) {
    const bubble = regions[i];
    if (bubble.detectedClass !== 'bubble' || bubble.status === 'processing') continue;
    const children = findContainedTextRegions(regions, bubble);
    if (children.length === 0) continue;
    const allDone = children.every(c => c.status === 'completed');
    let desired: Region['status'] | null = null;
    if (allDone) {
      if (bubble.status !== 'completed') desired = 'completed';
    } else if (bubble.status === 'completed' && !bubble.processedImageUrl) {
      desired = 'pending';
    }
    if (!desired) continue;
    if (!next) next = [...regions];
    next[i] = { ...bubble, status: desired };
  }
  return next;
};

/** True when the region has anything for the compositor to render. */
export const regionNeedsComposite = (region: Region): boolean =>
  !!region.editorErased || !!region.editorWhitedOut || !!getRegionEditorText(region).trim();

/** 编辑器侧对外的显示态：徽标 / dock 面板据此渲染，避免各处自行拼接规则。 */
export type EditorRegionDisplay = 'completed' | 'erased' | 'frozen' | 'pending';

/**
 * 由数据推导「这一格在编辑器里显示成什么」。规则（按优先级）：
 *  - 编辑器自己嵌字完成（editorComposited）→ 已完成；
 *  - AI 重绘独占（AI 已把结果画进图里，编辑器改不动 —— 见 useMangaEditor 的
 *    isAiOwned）→ 已完成；
 *  - 有效场景=擦除 且 AI 已完成（本框底图已干净，仍可继续排字）→ 已擦除；
 *  - 有 held-back 译文 → 已冻结；
 *  - 已擦除（本地泛洪 / AI 擦除底图）→ 已擦除；
 *  - 其余 completed（手工回填 / 旧版 AI 贴图）→ 已完成。
 *
 * `defaultIntent` = 全局默认场景：本框没单独设过红绘场景时按它判定意图。
 */
export const editorRegionDisplay = (
  region: Region,
  defaultIntent: RedrawIntent = 'translate'
): EditorRegionDisplay => {
  // 已完成的框用它"完成时"的场景（见 effectiveIntentOf），不跟随当前默认场景。
  const intent = effectiveIntentOf(region, defaultIntent);
  if (region.status === 'completed' && region.editorComposited) return 'completed';
  // AI 重绘优先级高于编辑器：这一格的画面就是 AI 的产物，编辑器既不能改也不该
  // 再往上排字（isAiOwned 拦住了所有编辑入口），所以它就是「已完成」。
  // 以前这里显示成「已冻结」（AI 翻译意图 + 已完成 + 非编辑器合成），但冻结的含义
  // 是「编辑器还握着一份没上屏的译文等你处理」—— 对 AI 成品是误导。翻译阶段主动
  // 冻结的框被 AI 重绘接手之后尤其明显：整页都显示成冻结，用户以为还有一堆译文
  // 悬着。画布上的冻结样式本来就排除了 AI 独占框（见 EditorCanvas 的
  // isFrozenRegion），这里只是让徽标与之一致。
  if (region.status === 'completed' && !region.editorComposited && !region.aiErasedBase) return 'completed';
  if (intent === 'erase' && region.aiErasedBase && !region.editorComposited) return 'erased';
  if (region.editorFrozenText?.trim()) return 'frozen';
  if (region.editorErased || region.aiErasedBase) return 'erased';
  if (region.status === 'completed') return 'completed';
  return 'pending';
};

/**
 * The font size the region typesets at when no explicit size is set — the same
 * auto-fit search the compositor runs (layoutText's binary search), computed
 * from the image dimensions and the region's box.
 *
 * Used to seed the ±5 font-size stepping, so the FIRST step continues from the
 * size that is actually on screen instead of a hard-coded default: the
 * compositor's resolved size is only published after a region has been
 * composited in this session (`computedFontSizes`), which is still empty right
 * after a reload — stepping then used to jump to 16±5.
 */
export const resolveAutoFontSize = (
  region: Region,
  imgW: number,
  imgH: number,
  preferVerticalDefault: boolean,
  /** Pass true when `previewUrl` is a compressed copy of the original (i.e.
   *  `previewUrl !== originalUrl`): the composite — and therefore the font
   *  size — lives in the preview's capped pixel space, not the original's. */
  previewIsCompressed = false
): number | undefined => {
  if (!imgW || !imgH) return undefined;
  const px = previewPixelSize(imgW, imgH, previewIsCompressed);
  const cropW = Math.max(1, Math.round((region.width / 100) * px.w));
  const cropH = Math.max(1, Math.round((region.height / 100) * px.h));
  return layoutText(
    getRegionEditorText(region),
    cropW,
    cropH,
    region.editorStyle,
    preferVerticalDefault
  )?.style.fontSize;
};

export interface CompositeResult {
  url: string;
  /** Resolved font size (also when auto-fit) — shown in the panel as reference. */
  fontSize?: number;
  /** 本版实际采用的实测墨色（自动取色，且量到了才有的）。调用方把它写回
   *  region.editorStyle 后，dock 的色块、画笔预览、会话恢复就都跟贴图一致了。 */
  textColor?: string;
  /** Overflow margin beyond the anchor box, as % of the FULL image size.
   *  The patch canvas extends this far past the crop on every side so text
   *  that overflows the box stays visible (user can then shrink font size). */
  marginXPct: number;
  marginYPct: number;
  /** 这一格**该擦但没擦成**（请求失败 / 超时 / 被「中断擦除」闸门拦下）。
   *  此时 `url` 为空串、没有任何贴图产出 —— 调用方必须**跳过整个写回**（保留点击
   *  前的贴图与状态），绝不能按「没什么可渲染」去拆贴图。 */
  eraseFailed?: boolean;
}

/**
 * Build the composited patch for a region. Returns null when the region has
 * no editor content (caller should then restore its un-edited state).
 *
 * Layer order (bottom → top): base → erase → whiteout → typeset text.
 *
 * When the typeset text overflows the box, the patch canvas is enlarged by
 * the overflow amount (+ slack) instead of clipping, so the user can see the
 * overflow and adjust the font size. `allowMargin=false` forces a crop-sized
 * patch; `includeText=false` produces a background-only patch (no typeset
 * text).
 *
 * `pythonBackendUrl` points at the unified Python backend; its /erase
 * endpoint (OpenCV inpaint) is preferred over the local fallback eraser.
 *
 * `contextBubbles` are the image's detected `bubble` boxes; they enlarge the
 * erasure ROI (see `resolveEraseRect`).
 *
 * `autoTextColor` (编辑器「自动取色」) lets the ink colour measured by the
 * eraser drive this layout's text colour instead of the AI's black/white
 * guess. Skipped when the box's colour was pinned by hand
 * (`editorStyle.colorSource === 'manual'`), so a hand-picked colour is never
 * silently replaced. The colour used is reported back on the result.
 *
 * `erasePersist` (可选) 把擦除底图接到持久层：内存缓存未命中时先查持久层（命中
 * 就跳过整条像素管线），新擦的结果落盘 —— 会话重开不必为同一几何再泛洪一次。
 */
export const compositeRegionPatch = async (
  imageEl: HTMLImageElement | HTMLCanvasElement,
  region: Region,
  erasedCache: Map<string, ErasedCacheEntry>,
  preferVerticalDefault: boolean,
  pythonBackendUrl?: string,
  contextBubbles?: Region[],
  allowMargin = true,
  includeText = true,
  autoTextColor = false,
  /** Optional stage sink for the editor's recomposite timing instrumentation. */
  onStage?: (stage: string) => void,
  /** Optional 擦除缓存持久化：缓存未命中时先查、擦完落盘（见 EraseCachePersist）。 */
  erasePersist?: EraseCachePersist,
  /** 「文字掩码精准擦除」开关（AppConfig.detectionTextMask）：关闭时擦除不带掩码
   *  （见 eraseRegionRoi）。**照进擦除缓存键** —— 切换开关必须让已缓存的擦除结果失效。 */
  useTextMask = false,
  /** 擦除引擎（AppConfig.eraseEngine）：'local' | 'flux' | 'hybrid' | 'lama'。同样**照进擦除缓存键** ——
   *  切引擎必须重新擦一遍，否则会拿本地擦除的旧结果冒充其它引擎的。 */
  eraseEngine: EraseEngine = 'local',
  /** 无 CUDA 时仍用 CPU 跑 FLUX（AppConfig.fluxAllowCpu）。**不进缓存键** ——
   *  它只决定「没有 CUDA 的机器上放不放行」，同一台机器上设备不会因此改变。 */
  fluxAllowCpu = false,
  /** 擦除请求的生命周期回调（只在真的发起 `/erase` 时触发；缓存命中不发）。
   *  调用方用它把这一格标成「擦除中」。整页擦除时永不触发（由整页 runner 自己标）。 */
  opts?: {
    onEraseState?: (state: 'start' | 'done' | 'failed') => void;
    /** 「整页擦除」（AppConfig.eraseWholePage）：拿这一页的干净整页（没有就跑一次）。
     *  返回 null = 整页没擦成，这一格按「没擦成」处理；`uncovered` = 方块掩码没盖住
     *  这一格当前的擦除矩形（见 PageBaseResult），退回逐框擦。 */
    ensurePageBase?: () => Promise<PageBaseResult | null>;
    /** FLUX 画布边长（AppConfig.fluxCanvas）。省略 = 512。**照进擦除缓存键** ——
     *  换档必须重新擦一遍，否则会拿低档的结果冒充高档的。 */
    fluxCanvas?: number;
  }
): Promise<CompositeResult | null> => {
  // AI「擦除」产物本身就是这一格的画面：即使这一格现在没有字、没有擦除、没有
  // 画笔（例如刚点了「冻结翻译」把译文撤出来），也必须继续出图 —— 否则贴图会被
  // 判成"没什么可渲染"而整块清掉，AI 重绘的结果就丢了。
  if (!regionNeedsComposite(region) && !eraseBaseUrlOf(region)) return null;

  const imgW = imageEl instanceof HTMLImageElement ? imageEl.naturalWidth : imageEl.width;
  const imgH = imageEl instanceof HTMLImageElement ? imageEl.naturalHeight : imageEl.height;
  const cropX = (region.x / 100) * imgW;
  const cropY = (region.y / 100) * imgH;
  const cropW = Math.max(1, Math.round((region.width / 100) * imgW));
  const cropH = Math.max(1, Math.round((region.height / 100) * imgH));

  // ── 1. Erasure (cached per region+geometry — the expensive step) ──────────
  // Runs BEFORE the layout: erasing also measures the original ink colour, and
  // 自动取色 feeds that colour into this very layout (the outline width scales
  // with the resolved font size, so the colour has to be known first).
  const text = getRegionEditorText(region);
  let erased: {
    img: HTMLImageElement | HTMLCanvasElement;
    sx: number; sy: number; sw: number; sh: number;
    dx: number; dy: number;
    /** 本次擦除量到的原文墨色（自动取色用）。 */
    textColor?: string;
  } | null = null;
  // aiErasedBase = AI「擦除」意图的产出，本框贴图就是干净底图：编辑器侧的擦除
  // 结果在这里一律作废（数据层已被清成 editorErased=false，这里是最后一道闸门），
  // 绝不可以在 AI 已经抹干净的底图上再跑一次泛洪擦除。
  if (region.editorErased && !region.aiErasedBase) {
    // Erase on the enlarged ROI (bubble ∪ text box + margin), not on the bare
    // text box — see resolveEraseRect. LaMa 用更大的上下文外扩，ROI 必须与
    // eraseRegionRoi 内算出来的一致，否则缓存条目 dx/w 会错位。
    const roi = resolveEraseRect(
      region, contextBubbles, imgW, imgH,
      eraseEngine === 'lama' ? LAMA_CONTEXT_PX : ERASE_EXPAND_PX
    );
    // The base token keeps erased-ROI caches from crossing bases: a region
    // erased on the ORIGINAL pixels must not reuse that cache once it is
    // composited onto an AI-redrawn bubble (aiBubbleBase), and vice versa.
    // ink2 = 取色算法版本：换了取样域/聚类逻辑后，缓存和持久层里旧的错色
    // （被白描边稀释成淡粉/淡红的那些）必须全部作废，不能继续复用。
    // mm = 手动涂抹掩码的版本（Region.manualEraseRev）：每涂一笔 +1，撤销回退 ——
    // 掩码变了必须重擦，否则同几何会拿旧结果冒充新掩码的。
    // c = FLUX 画布档位（opts.fluxCanvas）：换档出来的像素不一样，必须重擦。
    const key = `${regionGeomKey(region)}|${roi.x},${roi.y},${roi.w},${roi.h}|${region.aiBubbleBase ? 'ai' : 'orig'}|mask${useTextMask ? 1 : 0}|ink2|${eraseEngine}|mm${region.manualEraseRev ?? 0}|c${opts?.fluxCanvas ?? 512}`;
    let entry = erasedCache.get(region.id);
    if (!entry || entry.geomKey !== key) {
      // 持久层优先：同一几何上次会话已经擦过（图库是恢复出来的，几何一模一样），
      // 直接复用那份 ROI —— 整条像素管线都不用跑。只有用户主动改了输入（撤回
      // 擦除 / 拖动改几何 / 应用为原图）才会换键，才会真的重新擦一遍。
      const restored = erasePersist ? await erasePersist.load(region.id, key) : null;
      // 「整页擦除」：整页结果已在内存里就根本不用查持久层 / 发逐框请求。ensurePageBase
      // 只在「本来要发请求」这一处调用，所以换字体 / 会话恢复这类副作用重合成不会在
      // 冷页上突然跑一遍 FLUX。
      const hasPageBase = !!opts?.ensurePageBase;
      const page = !restored && opts?.ensurePageBase ? await opts.ensurePageBase() : null;
      if (restored) {
        if (entry) releaseObjectURL(entry.url);
        entry = restored;
        erasedCache.set(region.id, entry);
      } else if (page?.kind === 'page') {
        // 这一格直接从整页结果裁 —— **不发逐框请求、不写 per-region 缓存、不落盘**
        // （整页结果自己就是缓存，落盘只会挤掉 400 条配额）。伪 entry 落进下面现成的
        // 贴回数学：dx/dy = 框在整页里的偏移，贴回仍只取框 bbox，框外保持原图。
        entry = {
          geomKey: page.key,
          url: '',
          img: page.canvas,
          dx: Math.round(cropX),
          dy: Math.round(cropY),
          w: page.canvas.width,
          h: page.canvas.height,
        };
      } else if (hasPageBase && !page) {
        // 整页擦除没成（失败 / 超时 / 被中断）：按「这一格没擦成」处理，调用方回退。
        // 刻意**不**回落到逐框擦除 —— 用户选的就是整页。
        if (entry) {
          releaseObjectURL(entry.url);
          erasedCache.delete(region.id);
        }
        return { url: '', marginXPct: 0, marginYPct: 0, eraseFailed: true };
      } else {
        // 逐框擦：没开整页，或整页的方块掩码没盖住这一格（框被拖动 / 新增 / 解冻，
        // 见 PageBaseResult.uncovered）—— 那块没被重画过，裁整页只会拿到原文。
        // 几何 / kind / 参数 / 算法全在 eraseRegionRoi 里，和「翻译前预擦除整页」
        // 共用同一份实现 —— 擦除判定成立的前提就是两处擦出来的像素一致。
        opts?.onEraseState?.('start');
        const erasedRoi = await eraseRegionRoi(imageEl, region, {
          imgW,
          imgH,
          contextBubbles,
          pythonBackendUrl,
          useTextMask,
          // 自动取色开着就顺便带走墨色 —— 但只有手上真有掩码时才量得到；缺掩码
          // 的框（手画 / 旧会话）不在这里补推理，交给首帧之后的后台补色。
          wantInk: !!autoTextColor,
          engine: eraseEngine,
          allowCpu: fluxAllowCpu,
          fluxCanvas: opts?.fluxCanvas,
        });
        const { canvas: eraseCanvas, stats } = erasedRoi;
        if (!erasedRoi.ok) {
          // 没擦成：canvas 里还是原文像素。绝不能把它编码成「擦除底图」缓存 / 落盘
          // —— 那会让贴图变成「原文 + 译文叠字」，而状态还写着已擦除。
          opts?.onEraseState?.('failed');
          if (entry) {
            releaseObjectURL(entry.url);
            erasedCache.delete(region.id);
          }
          return { url: '', marginXPct: 0, marginYPct: 0, eraseFailed: true };
        }
        opts?.onEraseState?.('done');
        // 编码成 WebP（见 ERASE_IMAGE_TYPE）：这份 ROI 只算一次、之后被反复重画，
        // 但只会被编码这一次，所以有损编码不会累积；PNG 的编码耗时和落盘体积都不划算。
        const blob = await canvasToBlob(eraseCanvas, ERASE_IMAGE_TYPE, ERASE_IMAGE_QUALITY);
        if (entry) releaseObjectURL(entry.url);
        entry = {
          geomKey: key,
          url: URL.createObjectURL(blob),
          dx: Math.round(cropX - roi.x),
          dy: Math.round(cropY - roi.y),
          w: roi.w,
          h: roi.h,
          // 取色跟着缓存走：同一个几何只擦一次，之后每一版都要复用同一个墨色。
          textColor: stats?.textColor,
          bgColor: stats?.bgColor,
        };
        erasedCache.set(region.id, entry);
        // 落盘（best-effort，不 await）：下次会话同一几何直接命中。
        erasePersist?.save(region.id, entry, blob);
      }
    }
    // Decode once per cache entry — every composite redraws this ROI, and a
    // fresh loadImage() per composite measured ~20 ms.
    if (!entry.img) entry.img = await loadImage(entry.url);
    const erasedImg = entry.img;
    // Paste-back isolation: only the region's own bbox is taken from the
    // erased ROI (same guard as whiten_regions.py's final `final[y1:y2,x1:x2]
    // = erased[...]`). Whatever the eraser did outside the box is discarded,
    // so a leaky flood fill can never damage the outline or a neighbour.
    const sx = Math.max(0, entry.dx);
    const sy = Math.max(0, entry.dy);
    erased = {
      img: erasedImg,
      sx,
      sy,
      sw: Math.min(cropW, entry.w - sx),
      sh: Math.min(cropH, entry.h - sy),
      dx: entry.dx,
      dy: entry.dy,
      textColor: entry.textColor,
    };
  }
  onStage?.('erase');

  // 自动取色：检测阶段量到的墨色（Region.inkColor）直接用；旧会话走擦除
  // 响应头。**取色不阻塞合成** —— 检测没给色、又没擦除过的框由 useMangaEditor
  // 在首帧（黑字白边）出图后放到后台补色，拿到结果再重建这一格，避免用户
  // 盯着空白等 /erase 返回。
  const measuredColor =
    autoTextColor && pythonBackendUrl && region.editorStyle?.colorSource !== 'manual'
      ? region.inkColor ?? erased?.textColor ?? undefined
      : undefined;
  const styleAfterMeasure = measuredColor
    ? { ...region.editorStyle, color: measuredColor, outlineColor: undefined, outlineWidth: undefined }
    : region.editorStyle;
  // 「临时预览译文」的底色：白（历史行为）或黑（深色画面用）。铺的是纯色，所以
  // 整格铺色（冻结框批量处理用）：白 / 黑 / **实测底色**（后端 dry-run 量到的
  // bg_color，比纯白膏药自然得多）。字色和底色撞了就得翻到另一边 —— 黑底黑字 /
  // 白底白字什么都看不见；描边色跟着用底色（与底色融为一体，不会画出一圈突兀的
  // 灰边）。这里只改这一版贴图的渲染，数据层的字色一动不动。
  const whiteoutFill = region.editorWhiteoutFill === 'black'
    ? '#000000'
    : region.editorWhiteoutFill === 'measured'
      ? (region.editorWhiteoutColor || '#ffffff')
      : '#ffffff';
  const fillIsDark = isDarkColor(whiteoutFill);
  const needContrastFlip = region.editorWhitedOut
    && (fillIsDark ? isDarkColor(styleAfterMeasure?.color) : !isDarkColor(styleAfterMeasure?.color));
  const layoutStyle = needContrastFlip
    ? { ...styleAfterMeasure, color: fillIsDark ? '#ffffff' : '#000000', outlineColor: whiteoutFill, outlineWidth: undefined }
    : styleAfterMeasure;

  // ── 2. Layout: its block bounds decide the overflow margin ────────────────
  const layout = text.trim() ? layoutText(text, cropW, cropH, layoutStyle, preferVerticalDefault) : null;

  let mx = 0;
  let my = 0;
  if (layout && includeText && allowMargin) {
    const { blockW, blockH } = measureLayoutBlock(layout);
    const pad = layout.style.padding;
    const innerW = Math.max(8, cropW - pad * 2);
    const innerH = Math.max(8, cropH - pad * 2);
    // The block is centered in the box, so overflow spills evenly on both
    // sides. Slack (only when overflowing) covers punctuation overhang
    // (em-box offsets, rotations).
    const overX = Math.max(0, Math.ceil((blockW - innerW) / 2));
    const overY = Math.max(0, Math.ceil((blockH - innerH) / 2));
    const slack = overX > 0 || overY > 0 ? Math.ceil(layout.style.fontSize * 0.35) : 0;
    mx = overX + slack;
    my = overY + slack;
    // Bound the growth (see MAX_PATCH_MARGIN_RATIO): beyond this the patch
    // would be mostly empty canvas covering the neighbouring bubbles.
    mx = Math.min(mx, Math.round(cropW * MAX_PATCH_MARGIN_RATIO));
    my = Math.min(my, Math.round(cropH * MAX_PATCH_MARGIN_RATIO));
  }
  onStage?.('layout+margin');

  const canvas = document.createElement('canvas');
  canvas.width = cropW + mx * 2;
  canvas.height = cropH + my * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.drawImage(imageEl, cropX, cropY, cropW, cropH, mx, my, cropW, cropH);
  // Paste the erased ROI on top of the base (below whiteout / text).
  if (erased && erased.sw > 0 && erased.sh > 0) {
    ctx.drawImage(
      erased.img,
      erased.sx, erased.sy, erased.sw, erased.sh,
      mx + Math.max(0, -erased.dx), my + Math.max(0, -erased.dy), erased.sw, erased.sh
    );
  }
  onStage?.('base-draw');

  // 1.5 Brute-force whiteout (text_free quick fix: covers the whole crop —
  // complex background included — so typeset text sits on a clean box).
  // 底色由 Region.editorWhiteoutFill 决定（默认白，见白底预览 / 黑底预览）。
  if (region.editorWhitedOut) {
    ctx.fillStyle = whiteoutFill;
    ctx.fillRect(mx, my, cropW, cropH);
  }

  // 2. Typeset text — last, so it always sits above the erase / whiteout
  // layers. Skipped for the background-only patch (includeText=false).
  if (layout && includeText) {
    ctx.save();
    ctx.translate(mx, my);
    drawTextLayout(ctx, layout, cropW, cropH);
    ctx.restore();
  }
  onStage?.('layers(text)');

  const url = await canvasToObjectURL(canvas);
  onStage?.('encode(webp)');

  return {
    url,
    fontSize: layout?.style.fontSize,
    textColor: measuredColor,
    marginXPct: (mx / imgW) * 100,
    marginYPct: (my / imgH) * 100,
  };
};

/** Release a region's cached erased base (e.g. when the region is deleted). */
export const releaseErasedCacheEntry = (
  regionId: string,
  erasedCache: Map<string, ErasedCacheEntry>
): void => {
  const entry = erasedCache.get(regionId);
  if (entry) {
    releaseObjectURL(entry.url);
    erasedCache.delete(regionId);
  }
};
