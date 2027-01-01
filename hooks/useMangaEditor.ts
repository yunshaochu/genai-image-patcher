import { useCallback, useEffect, useRef, useState } from 'react';
import { AppConfig, Region, RegionTextMask, UploadedImage, RedrawIntent, effectiveIntentOf, EMPTY_TEXT_MARK, isTranslationHandled } from '../types';
import { loadImage, releaseObjectURL, cloneObjectUrl } from '../services/imageUtils';
import { translateEditorRegions } from '../services/editorTranslate';
import { PageTerm } from '../services/glossaryBook';
import {
  compositeRegionPatch,
  measureRegionInk,
  assessRegionErase,
  regionNeedsComposite,
  findCoveringCompletedBubble,
  findContainedTextRegions,
  syncBubbleStatuses,
  eraseBaseUrlOf,
  buildErasedPageCanvas,
  erasePageCanvas,
  pageEraseKey,
  pageMaskCovers,
  assessHybridRoute,
  resolveEraseRect,
  regionToPx,
  maskBitmap,
  ErasedCacheEntry,
  EraseCachePersist,
  PageEraseResult,
  PxRect,
} from '../services/mangaEditor';
import { editorFontStack, ensureEditorFontLoaded, fontIdFromStack } from '../services/fontService';
import { runWithConcurrency } from '../services/concurrencyUtils';
import { t } from '../services/translations';
import {
  abortEraseRequests,
  resumeEraseRequests,
  isEraseStopped,
  EraseAssessment,
} from '../services/textErase';
import {
  loadEraseRecord,
  saveEraseRecord,
  deleteEraseRecordsForRegion,
  clearEraseRecords,
} from '../services/sessionStore';


/**
 * 「跑完再回头重试」轮数的兜底默认值（编辑器批量翻译）。
 *
 * 实际轮数由 config.maxRetryRounds 配置（设置面板「整批重试轮数」可调，0 = 关闭）；
 * 这里只在配置缺失时兜底。机制本身：一整批翻译结束后再扫一遍图库，只要还有未翻译
 * 成功的框（对应页的调用失败 / 返回空），就再跑一整批，最多这么多轮。译文已经落地
 * 的框会被 pickTranslateTargets 过滤掉，所以重复扫描是幂等且几乎零成本的。
 */
const DEFAULT_MAX_END_RETRY_ROUNDS = 3;

/**
 * AI-owned region: completed by the image-generation pipeline, not by the
 * editor. Editor operations (erase / text / brush / translate) must
 * never touch these — the AI patch always wins. Conversely, editor-completed
 * regions (editorComposited=true) are excluded from AI processing because the
 * AI only picks up pending/failed regions.
 */
export const isAiOwned = (r: Region): boolean =>
  r.status === 'completed' && !r.editorComposited && !r.aiErasedBase;

/**
 * 「编辑器泛洪擦除」过的框 —— 「重新擦除」的作用目标（见 reeraseInImage）。
 *
 * 只认 editorErased（编辑器自己擦出来的那层）。AI 重绘的「擦除」产物
 * （aiErasedBase）不是编辑器擦的，绝不能重做；AI 独占框同理跳过。
 *
 * `onlyInsideBubble`（AppConfig.eraseOnlyInsideBubble）打开时再掐一道：只要检测为
 * 气泡内文字的框（text_bubble）。气泡外的自由文字 / 拟声词用本地擦除往往越擦越糊，
 * 那一类留给 AI 重绘的「擦除」场景或冻结更合适。判定只看检测类别，手画框
 * （没有 detectedClass）按「气泡外」处理。
 */
export const isReerasableRegion = (r: Region, onlyInsideBubble = false): boolean =>
  !r.contextOnly && !isAiOwned(r) && !r.aiErasedBase && !!r.editorErased &&
  (!onlyInsideBubble || r.detectedClass === 'text_bubble');

/**
 * Detected `bubble` boxes of an image (kept as context-only regions). They are
 * handed to the compositor so erasure runs on the whole bubble instead of the
 * bare text box.
 */
const getContextBubbles = (img: UploadedImage): Region[] =>
  img.regions.filter(r => r.detectedClass === 'bubble');

/** AI「擦除」产物的干净底图（定义在 services/mangaEditor，合成器也要用）。 */

/**
 * Base image the compositor builds a region's patch from. Normally the plain
 * preview; for aiBubbleBase regions the covering AI-redrawn bubble patch is
 * drawn in first, so typeset text sits on the clean bubble (and any explicit
 * re-erasure runs on the AI base instead of resurrecting original pixels).
 * Falls back to the plain preview when the bubble patch is unavailable.
 */
const buildEditorBase = async (
  img: UploadedImage,
  region: Region
): Promise<HTMLImageElement | HTMLCanvasElement> => {
  const imageEl = await loadImage(img.previewUrl);
  // AI「擦除」意图：本框那份干净底图 —— 先按锚点铺回整图，后续排版直接落在它
  // 上面，而且不再做泛洪擦除（原文早被 AI 抹掉）。底图尺寸就是当时的框，不带
  // 编辑器的溢出边距（patchMargin* 是合成结果的属性，不是底图的）。
  const eraseBaseUrl = eraseBaseUrlOf(region);
  if (region.aiErasedBase && eraseBaseUrl) {
    const base = document.createElement('canvas');
    base.width = imageEl.naturalWidth;
    base.height = imageEl.naturalHeight;
    const bctx = base.getContext('2d');
    if (!bctx) return imageEl;
    bctx.drawImage(imageEl, 0, 0);
    try {
      const patchImg = await loadImage(eraseBaseUrl);
      const ax = ((region.anchorX ?? region.x) / 100) * base.width;
      const ay = ((region.anchorY ?? region.y) / 100) * base.height;
      const aw = ((region.anchorWidth ?? region.width) / 100) * base.width;
      const ah = ((region.anchorHeight ?? region.height) / 100) * base.height;
      bctx.drawImage(patchImg, ax, ay, aw, ah);
    } catch (e) {
      console.warn('Failed to overlay AI erased base for region', region.id, e);
    }
    return base;
  }
  if (!region.aiBubbleBase) return imageEl;
  const bubble = findCoveringCompletedBubble(img.regions, region);
  if (!bubble?.processedImageUrl) return imageEl;
  const base = document.createElement('canvas');
  base.width = imageEl.naturalWidth;
  base.height = imageEl.naturalHeight;
  const bctx = base.getContext('2d');
  if (!bctx) return imageEl;
  bctx.drawImage(imageEl, 0, 0);
  try {
    const patchImg = await loadImage(bubble.processedImageUrl);
    const ax = ((bubble.anchorX ?? bubble.x) / 100) * base.width;
    const ay = ((bubble.anchorY ?? bubble.y) / 100) * base.height;
    const aw = ((bubble.anchorWidth ?? bubble.width) / 100) * base.width;
    const ah = ((bubble.anchorHeight ?? bubble.height) / 100) * base.height;
    bctx.drawImage(patchImg, ax, ay, aw, ah);
  } catch (e) {
    console.warn('Failed to overlay AI bubble base for region', region.id, e);
  }
  return base;
};

/** 「涂抹擦除」松手时 EditorCanvas 交过来的一笔。 */
export interface ManualEraseStroke {
  imageId: string;
  /** 本笔像素（白 = 要擦），整页 preview 尺寸的画布（与擦除源图同分辨率）。 */
  canvas: HTMLCanvasElement;
  /** 本笔在整页像素坐标系里的包围盒。 */
  bbox: PxRect;
}

/** 新建框时四周留的边距：与 resolveEraseRect 的 ERASE_EXPAND_PX 同值，让擦除 ROI
 *  的边界落在框外一点（否则泛洪的「外部可达」从框边起算，框边的字擦不掉）。 */
const MANUAL_REGION_MARGIN_PX = 8;

/** leftover 里小于这么多像素的连通域当噪点丢掉，不为它单独开一个框。 */
const MANUAL_MIN_COMPONENT_AREA = 12;

const canvasToPngBase64 = (canvas: HTMLCanvasElement): string =>
  canvas.toDataURL('image/png').split(',')[1] || '';

/** 旧的手动掩码 ∪ 本笔 → 新掩码（页锚定 rect，黑底白字）。 */
const mergeManualMask = async (
  imgW: number,
  imgH: number,
  old: RegionTextMask | undefined,
  stroke: ManualEraseStroke
): Promise<RegionTextMask> => {
  const { bbox } = stroke;
  const oldRect = old
    ? {
        x: (old.rect.x / 100) * imgW,
        y: (old.rect.y / 100) * imgH,
        w: Math.max(1, (old.rect.w / 100) * imgW),
        h: Math.max(1, (old.rect.h / 100) * imgH),
      }
    : null;
  const x1 = Math.max(0, Math.floor(Math.min(bbox.x, oldRect ? oldRect.x : bbox.x)));
  const y1 = Math.max(0, Math.floor(Math.min(bbox.y, oldRect ? oldRect.y : bbox.y)));
  const x2 = Math.min(imgW, Math.ceil(Math.max(bbox.x + bbox.w, oldRect ? oldRect.x + oldRect.w : bbox.x + bbox.w)));
  const y2 = Math.min(imgH, Math.ceil(Math.max(bbox.y + bbox.h, oldRect ? oldRect.y + oldRect.h : bbox.y + bbox.h)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, x2 - x1);
  canvas.height = Math.max(1, y2 - y1);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (oldRect) {
    const bmp = await maskBitmap(old!.png);
    if (bmp) {
      ctx.drawImage(bmp, oldRect.x - x1, oldRect.y - y1, oldRect.w, oldRect.h);
      bmp.close();
    }
  }
  ctx.drawImage(
    stroke.canvas,
    bbox.x, bbox.y, bbox.w, bbox.h,
    bbox.x - x1, bbox.y - y1, bbox.w, bbox.h
  );
  return {
    png: canvasToPngBase64(canvas),
    rect: {
      x: (x1 / imgW) * 100,
      y: (y1 / imgH) * 100,
      w: (canvas.width / imgW) * 100,
      h: (canvas.height / imgH) * 100,
    },
  };
};

/**
 * 本笔里**没被任何受影响框盖住**的像素（要拿去自动补框）。
 * 返回切到本笔 bbox 的画布（透明 = 不属于 leftover）+ 各连通域的 bbox（局部坐标）。
 */
const leftoverComponents = (
  stroke: ManualEraseStroke,
  boxes: { x1: number; y1: number; x2: number; y2: number }[]
): { canvas: HTMLCanvasElement; comps: PxRect[] } => {
  const { bbox } = stroke;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bbox.w));
  canvas.height = Math.max(1, Math.round(bbox.h));
  const ctx = canvas.getContext('2d');
  if (!ctx) return { canvas, comps: [] };
  ctx.drawImage(stroke.canvas, bbox.x, bbox.y, bbox.w, bbox.h, 0, 0, canvas.width, canvas.height);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = '#000';
  for (const b of boxes) {
    ctx.fillRect(b.x1 - bbox.x, b.y1 - bbox.y, b.x2 - b.x1, b.y2 - b.y1);
  }
  const w = canvas.width;
  const h = canvas.height;
  const data = ctx.getImageData(0, 0, w, h).data;
  const seen = new Uint8Array(w * h);
  const comps: PxRect[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (seen[i] || data[i * 4 + 3] < 128) continue;
    let x1 = i % w;
    let x2 = x1;
    let y1 = Math.floor(i / w);
    let y2 = y1;
    let area = 0;
    seen[i] = 1;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop() as number;
      const px = p % w;
      const py = Math.floor(p / w);
      area++;
      if (px < x1) x1 = px;
      if (px > x2) x2 = px;
      if (py < y1) y1 = py;
      if (py > y2) y2 = py;
      if (px > 0) { const q = p - 1; if (!seen[q] && data[q * 4 + 3] >= 128) { seen[q] = 1; stack.push(q); } }
      if (px < w - 1) { const q = p + 1; if (!seen[q] && data[q * 4 + 3] >= 128) { seen[q] = 1; stack.push(q); } }
      if (py > 0) { const q = p - w; if (!seen[q] && data[q * 4 + 3] >= 128) { seen[q] = 1; stack.push(q); } }
      if (py < h - 1) { const q = p + w; if (!seen[q] && data[q * 4 + 3] >= 128) { seen[q] = 1; stack.push(q); } }
    }
    if (area >= MANUAL_MIN_COMPONENT_AREA) {
      comps.push({ x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1 });
    }
  }
  return { canvas, comps };
};

/** 撤销栈里的一笔：记下被改动框的旧值与本笔自动补出来的框。 */
interface ManualStrokeEntry {
  imageId: string;
  /** `frozenText` = 这一笔之前该框冻结着的译文（涂到冻结框 = 解冻，撤销时退回冻结区）。 */
  prev: Map<string, { mask?: RegionTextMask; rev?: number; erased?: boolean; frozenText?: string }>;
  createdIds: string[];
  touchedIds: string[];
}

/**
 * 一次显式擦除动作的快照：动作把这一格从 `prev` 改成 `next`。
 * `/erase` 失败或被中断时按它回退 —— **只回退擦除相关字段**（见 revertEraseFields），
 * 且只在「当前值仍等于 next」时才回退，等待期间用户改过的东西一律不动。
 */
interface EraseSnapshot {
  prev: Region;
  next: Region;
  /** 涂抹擦除那一笔（回退时要把这一笔从撤销栈摘掉，并删掉它自动补出来的框）。 */
  stroke?: ManualStrokeEntry;
}

/** 擦除失败 / 中断时会被回退的字段。其余字段（字、字号、颜色、几何……）一律不动。 */
const revertEraseFields = (current: Region, snap: EraseSnapshot): Region => {
  const out = { ...current };
  if (Object.is(current.editorErased, snap.next.editorErased)) out.editorErased = snap.prev.editorErased;
  if (Object.is(current.editorFrozenText, snap.next.editorFrozenText)) out.editorFrozenText = snap.prev.editorFrozenText;
  if (Object.is(current.editorText, snap.next.editorText)) out.editorText = snap.prev.editorText;
  if (Object.is(current.manualEraseMask, snap.next.manualEraseMask)) out.manualEraseMask = snap.prev.manualEraseMask;
  if (Object.is(current.manualEraseRev, snap.next.manualEraseRev)) out.manualEraseRev = snap.prev.manualEraseRev;
  return out;
};

/**
 * 整页擦除会动哪些框：非气泡上下文、非 AI 独占、非 AI「擦除」底图、非 AI 重绘气泡
 * （`aiBubbleBase` 的擦除底图是「先铺 AI 气泡贴图再擦」，整页结果来自纯 preview，
 * 直接用会把框内的 AI 气泡盖回原图像素）、非冻结（冻结的语义就是原图复原）。
 */
const isPageErasable = (r: Region): boolean =>
  !r.contextOnly && !isAiOwned(r) && !r.aiErasedBase && !r.aiBubbleBase
  && !r.editorFrozenText?.trim();

/**
 * 「擦除本页」的作用目标（右侧面板按钮的计数与实际执行共用这一份判定）：
 * 可擦、且**还没擦过**的框。冻结 / AI 独占 / AI 擦除底图 / AI 重绘气泡 / 上下文框
 * 都不算 —— 手动冻结是用户显式交给 AI 重绘的，整页按钮不碰。
 */
export const isPendingEraseRegion = (r: Region, onlyInsideBubble = false): boolean =>
  !r.contextOnly && !isAiOwned(r) && !r.aiErasedBase && !r.aiBubbleBase
  && !r.editorFrozenText?.trim() && !r.editorErased
  && (!onlyInsideBubble || r.detectedClass === 'text_bubble');

/** 一次合成怎么取擦除底图（见 recompositeRegionInner 的 ensurePageBase）。 */
interface CompositeOpts {
  /** true = 走整页结果；false = 只擦这一格（框内面板的单框 / 批量擦除、解冻）。
   *  省略 = 跟随「整页擦除」开关。 */
  pageBase?: boolean;
}

interface UseMangaEditorParams {
  images: UploadedImage[];
  updateImage: (id: string, updater: (img: UploadedImage) => UploadedImage) => void;
  config: AppConfig;
  setErrorMsg: (msg: string | null) => void;
  /** 每页翻译的术语落地口（术语表 v2）：本页刚翻完的框（sourceText/editorText
   *  已写好）+ AI 上报的术语。实现方负责合并进术语树，并（glossaryAutoUnify
   *  开着时）按已选标准译名改写本页框文本——返回值会替换原数组进入后续的
   *  状态提交与合成，所以自动统一的页面第一次上屏就是统一后的样子。 */
  onPageTerms?: (imageId: string, regions: Region[], terms: PageTerm[]) => Region[];
}

/**
 * Wait after the last keystroke before a text/style edit is composited.
 *
 * Was 200 ms. Measured (see the editorPerf instrumentation): a composite costs
 * ~10–38 ms wall time, of which only the canvas draws (~1–5 ms) block the main
 * thread — the WebP encode in toBlob runs off it. Coalescing is still useful
 * (it keeps one composite per typing pause), but 200 ms made the debounce 80%
 * of the perceived "type → see it" latency, so it is down to 120 ms.
 */
const RECOMPOSITE_DEBOUNCE_MS = 120;
/**
 * Debounce for DISCRETE editor actions (± font size, direction flip, erase
 * toggle, Ctrl+wheel step). They always come in short bursts (rapid clicks /
 * a wheel gesture), so a shorter window still coalesces them into one
 * composite while cutting the feedback latency from ~285 ms to ~150 ms.
 */
export const DISCRETE_RECOMPOSITE_DEBOUNCE_MS = 80;

// ---------------------------------------------------------------------------
// Timing instrumentation for the recomposite pipeline (temporary — delete this
// block and its call sites once tuned, or silence it at runtime with
// `window.__editorPerf = false` in the console).
//
// Every composite logs one line:
//   输入→开始合成(=防抖) | 合成[各阶段明细] | 提交→上屏 | 总计
// and emits performance marks for the DevTools timeline, so the perceived
// "edit → the picture actually changes" delay can be attributed to a stage.
// ---------------------------------------------------------------------------
export const editorPerfOn = (): boolean =>
  (globalThis as { __editorPerf?: boolean }).__editorPerf !== false;

const editorPerfMark = (name: string) => {
  try { performance.mark(name); } catch { /* ignore */ }
};

/** 0.1 ms resolution — keeps the console lines short. */
const perfMs = (v: number) => Math.round(v * 10) / 10;

/** Editor fields a caller may merge into a region. */
type EditorFieldUpdates =
  Partial<Pick<Region, 'editorText' | 'editorErased'>> & { editorStyle?: Region['editorStyle'] };

/**
 * Apply editor field updates to a region.
 *
 * Shared by the state update and by the explicit region handed to an IMMEDIATE
 * composite: a composite that runs before React commits the update would
 * otherwise read the previous region out of the store and re-render the old
 * content (the "picture is one edit behind" bug).
 */
const mergeEditorUpdates = (region: Region, updates: EditorFieldUpdates): Region => {
  const next: Region = { ...region, ...updates };
  // Typing text into a frozen region is an implicit unfreeze — the held-back
  // translation is superseded by the user's own text.
  if (updates.editorText?.trim()) next.editorFrozenText = undefined;
  if (updates.editorStyle !== undefined) {
    next.editorStyle = { ...region.editorStyle, ...updates.editorStyle };
  }
  return next;
};

/**
 * State engine for the in-place manga text editor (editor workflow mode).
 *
 * All editor data lives on Region fields (editorText / editorErased /
 * editorStyle / manualEraseMask) so it survives re-renders and is captured by
 * image history. This hook only owns two volatile things: the erased-base
 * cache (purely a performance cache — rebuildable at any time) and per-region
 * debounce timers.
 */
export function useMangaEditor({ images, updateImage, config, setErrorMsg, onPageTerms }: UseMangaEditorParams) {
  const [busy, setBusy] = useState(false);
  // True while an auto-translate run (single page or batch) is in flight —
  // drives the dock's stop button. Distinct from `busy`, which erase
  // operations also set.
  const [translating, setTranslating] = useState(false);
  // AbortController of the in-flight translation (single-page runs own it;
  // batch runs share one controller across images).
  const translateAbortRef = useRef<AbortController | null>(null);
  // Images whose translation is currently in flight. The dock keys per-region
  // editing off this: during a BATCH run the pages already finished (and the
  // ones not started yet) stay editable — only the pages being translated are
  // locked, because their regions are about to be overwritten by the AI. A Set
  // (not a single id) because 处理选项的「并发执行」sends several pages at once.
  const [translatingImageIds, setTranslatingImageIds] = useState<Set<string>>(() => new Set());

  /** Add / remove one page from the in-flight translate set (并发批次会同时有多个). */
  const markTranslatingImage = useCallback((imageId: string, on: boolean) => {
    setTranslatingImageIds(prev => {
      if (on === prev.has(imageId)) return prev;
      const next = new Set(prev);
      if (on) next.add(imageId); else next.delete(imageId);
      return next;
    });
  }, []);
  // regionId → last resolved font size (auto-fit or manual), for panel display.
  const [computedFontSizes, setComputedFontSizes] = useState<Record<string, number>>({});
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const configRef = useRef(config);
  configRef.current = config;

  /**
   * Per-image flavour of the global `busy` lock, mirroring the dock's
   * `regionEditLocked`: during a translate run only the page(s) actually being
   * translated are frozen (their regions are about to be overwritten by the AI),
   * while erase still locks every page. Used by the region operations the
   * user may run mid-batch (freeze / unfreeze) so a completed page stays
   * editable while the next one renders.
   */
  const isImageLocked = useCallback(
    (imageId: string) => busy && (!translating || translatingImageIds.has(imageId)),
    [busy, translating, translatingImageIds],
  );

  // regionId → { geomKey, url } — cache of the erased base crop.
  const erasedCacheRef = useRef<Map<string, ErasedCacheEntry>>(new Map());
  const debounceRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  /** `imageId|regionId` → timestamp of that box's last user edit, consumed by
   *  the recomposite timing (measures the whole input → painted latency). */
  const editStampRef = useRef<Map<string, number>>(new Map());
  /** Regions whose composite is currently running — two overlapping composites
   *  could write their patches out of order and leave the older one on screen. */
  const compositingRef = useRef<Set<string>>(new Set());
  /** Key → when its last composite STARTED (drives the leading-edge rule). */
  const compositedAtRef = useRef<Map<string, number>>(new Map());
  /** 后台补色已经排队过的 `imageId|regionId|几何` —— 首帧用黑字白边出图后，
   *  同一几何只打一次 /erase，避免每次重绘都重复请求。 */
  const inkFetchRef = useRef<Set<string>>(new Set());

  /**
   * Drop a region's cached erased base (the blob URL + the decoded copy).
   *
   * The cache is only advisory: it invalidates on geometry / original-vs-AI-base
   * change, so it must be dropped EXPLICITLY when the user takes an erasure back
   * — otherwise re-erasing the same box would silently reuse the stale result
   * and never ask the backend again (a backend algorithm update or a residue-y
   * pass would stay on screen forever).
   *
   * 落盘的那份一起删：这个方法就是「用户主动要求重擦」的信号（撤回擦除 / 冻结 /
   * 重置），留着持久记录会让同一个几何永远命中旧结果，用户的重擦点了也没用。
   */
  const dropErasedCache = useCallback((regionId: string) => {
    const entry = erasedCacheRef.current.get(regionId);
    if (entry) {
      releaseObjectURL(entry.url);
      erasedCacheRef.current.delete(regionId);
    }
    void deleteEraseRecordsForRegion(regionId);
  }, []);

  // ── 擦除中 / 失败回退 ──────────────────────────────────────────────────
  //
  // FLUX 一框 5.5s：点下「擦除原文」到 /erase 返回 200 之间，这一格必须显示成
  // 「擦除中」而不是「已擦除」；请求失败或被「中断擦除」闸门拦下时，这一格要回到
  // 点击之前的状态（数据字段按快照回退，画面保留点击前的贴图 —— 合成结果整个不写回）。
  /** 正在等 /erase 的框（徽标显示「擦除中」、单框按钮禁用、工具条显示中断按钮）。 */
  const [erasingIds, setErasingIds] = useState<Set<string>>(() => new Set());
  /** 「中断擦除」闸门当前是否处于已中断状态（工具条据此显示「恢复」）。 */
  const [eraseStopped, setEraseStopped] = useState(false);
  /** `imageId|regionId` → 未结算的擦除快照。 */
  const eraseSnapshotRef = useRef<Map<string, EraseSnapshot>>(new Map());
  /** regionId → 回退纪元。回退一次 +1；期间在飞的合成结果写回前对不上就作废。 */
  const revertEpochRef = useRef<Map<string, number>>(new Map());

  const markErasing = useCallback((regionId: string) => {
    setErasingIds(prev => {
      if (prev.has(regionId)) return prev;
      const next = new Set(prev);
      next.add(regionId);
      return next;
    });
  }, []);

  const clearErasing = useCallback((regionId: string) => {
    setErasingIds(prev => {
      if (!prev.has(regionId)) return prev;
      const next = new Set(prev);
      next.delete(regionId);
      return next;
    });
  }, []);

  /**
   * 记一次显式擦除动作（改状态**之前**调）：prev = 改之前，next = 改之后。
   * 同框上一笔还没结算时**保留最初的 prev、只更新 next** —— 连点两次擦除后失败，
   * 要退回到第一次点击之前，而不是第二次。
   */
  const recordEraseSnapshot = useCallback((
    imageId: string,
    prev: Region,
    next: Region,
    stroke?: ManualStrokeEntry
  ) => {
    const key = `${imageId}|${prev.id}`;
    const existing = eraseSnapshotRef.current.get(key);
    eraseSnapshotRef.current.set(key, { prev: existing?.prev ?? prev, next, stroke });
    markErasing(prev.id);
  }, [markErasing]);

  /** 中断：正在飞的与之后排队的 /erase 请求全部作废（见 services/textErase）。 */
  const abortErase = useCallback(() => {
    abortEraseRequests();
    setEraseStopped(true);
  }, []);

  /** 放行（任何显式擦除动作 / 工具条的「恢复」按钮）。 */
  const resumeErase = useCallback(() => {
    resumeEraseRequests();
    setEraseStopped(false);
  }, []);

  /** 这一格的擦除没擦成：回退字段 + 丢缓存 + 作废期间在飞的合成结果。 */
  const revertErasedRegion = useCallback((imageId: string, regionId: string) => {
    const key = `${imageId}|${regionId}`;
    const snap = eraseSnapshotRef.current.get(key);
    eraseSnapshotRef.current.delete(key);
    revertEpochRef.current.set(regionId, (revertEpochRef.current.get(regionId) ?? 0) + 1);
    // 失败的 ROI 绝不能留在缓存 / 落盘里：下次重试必须真的重新请求。
    dropErasedCache(regionId);
    if (!snap) return;
    if (snap.stroke) {
      const stack = strokeStackRef.current;
      const i = stack.indexOf(snap.stroke);
      if (i >= 0) stack.splice(i, 1);
    }
    const created = new Set(snap.stroke?.createdIds ?? []);
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions
        .filter(r => !created.has(r.id))
        .map(r => (r.id === regionId ? revertEraseFields(r, snap) : r)),
    }));
    // 显式动作被回退才提示（副作用触发的重擦没有快照，不打扰）。
    setErrorMsg(t(configRef.current.language, 'eraseReverted'));
  }, [dropErasedCache, updateImage, setErrorMsg]);

  // Release all cached erased bases on unmount.
  useEffect(() => {
    const cache = erasedCacheRef.current;
    const timers = debounceRef.current;
    return () => {
      cache.forEach(e => releaseObjectURL(e.url));
      cache.clear();
      timers.forEach(t => clearTimeout(t));
      timers.clear();
    };
  }, []);

  const getImage = useCallback(
    (imageId: string) => imagesRef.current.find(i => i.id === imageId),
    []
  );

  // ── 整页擦除（FLUX）──────────────────────────────────────────────────
  //
  // 开关打开后（仅 eraseEngine === 'flux'）：擦除不再一框一个请求，而是整张图交给
  // FLUX 擦一遍（不传掩码），结果按页缓存；每一格的擦除底图从整页结果里裁，框外
  // 保留原图。一页只跑一次，之后任何框要擦都直接命中缓存。
  /** imageId → 这一页的干净整页（+ 键）。只在内存，不落盘。 */
  const pageErasedRef = useRef<Map<string, PageEraseResult>>(new Map());
  /** imageId → 正在跑的整页擦除（单飞：同页并发只跑一次）。 */
  const pageRunRef = useRef<Map<string, {
    key: string;
    promise: Promise<PageEraseResult | null>;
  }>>(new Map());
  /** 整页跑成功后「标记全页可擦框 + fan-out」—— 定义在 scheduleRecomposite 之后，
   *  这里先放 ref 供 recompositeRegionInner 回调。 */
  const applyPageEraseRef = useRef<((imageId: string, triggerRegionId: string) => void) | null>(null);
  /** 已经 fan-out 过的整页结果（`${imageId}|${整页键}`）。fan-out 会把全页的框
   *  重新排队合成，而那些合成又会命中整页缓存 —— 不记这一笔就会「合成 → fan-out
   *  → 合成」无限循环。整页键变了（换底图）自然允许再 fan-out 一次。 */
  const pageFanoutRef = useRef<Set<string>>(new Set());
  /** 整页结果的「代」：作废一次 +1 —— 在途的那一趟回来时对不上就不再写缓存。 */
  const pageEpochRef = useRef<Map<string, number>>(new Map());
  /**
   * imageId → 「这一页在那个键下没有 FLUX 的活可干」（混合：所有可擦框都判成平底）。
   * 没有它，每个框的合成都会重新探测一遍全页 —— N 个框就是 N×N 次 dry-run。
   * 只记「判据结论」，不记失败（失败要允许下次重试）；显式动作（重新擦除 / 擦除本页）
   * 会清掉它，框变了也能重新探测。
   */
  const pageSkipRef = useRef<Map<string, string>>(new Map());

  /**
   * 丢掉这一页的整页擦除缓存（在途的那一趟也作废），并允许它重新 fan-out。
   * 只有「重新擦除」走这里 —— 其它重合成（改字 / 换字号 / 拖框）一律复用缓存；
   * 框内面板的单框 / 批量擦除根本不碰整页结果。
   */
  const invalidatePageErased = useCallback((imageId: string) => {
    pageErasedRef.current.delete(imageId);
    pageRunRef.current.delete(imageId);
    pageSkipRef.current.delete(imageId);
    pageEpochRef.current.set(imageId, (pageEpochRef.current.get(imageId) ?? 0) + 1);
    pageFanoutRef.current.forEach(k => {
      if (k.startsWith(`${imageId}|`)) pageFanoutRef.current.delete(k);
    });
  }, []);

  /** 整页擦除开着吗：FLUX 与混合都算（混合只有「归 FLUX 的那些框」走整页）。
   *  LaMa 不走整页（整页擦除是 FLUX 的专属路径）。 */
  const pageModeActive = useCallback(
    () => (configRef.current.eraseEngine === 'flux' || configRef.current.eraseEngine === 'hybrid')
      && !!configRef.current.eraseWholePage,
    []
  );

  /**
   * 整页掩码用不用方块（AppConfig.eraseWholePageBoxes，进阶选项，默认关）。
   *
   * 实测「框外涂白」开着的时侯这个开关对最终画面没有可见影响（贴回只取框 bbox，框外
   * 根本不贴回），所以它从"混合引擎强制开"降级成普通的默认关开关：混合的路由靠
   * pageRegionIds 名单守住（平底框不裁整页结果），不再依赖掩码把平底框挡在外面。
   */
  const pageBoxMask = useCallback(
    () => !!configRef.current.eraseWholePageBoxes,
    []
  );

  /**
   * 拿这一页的干净整页（没有就跑一次）。返回 null = 整页没擦成（失败 / 超时 / 被
   * 「中断擦除」闸门拦下 / 混合下一页复杂框都没有），调用方按「这一格没擦成」处理
   * （混合会退回逐框，见 recompositeRegionInner 的 ensurePageBase）。
   *
   * 方块掩码开着时，掩码 = 参与本次整页的框当前的擦除矩形（resolveEraseRect）整块
   * 涂白，结果里带上 covered —— 之后哪一格的矩形不在 covered 里（框被拖动 / 新增 /
   * 解冻）就不许裁这份整页（见 pageMaskCovers）。框变了**不换缓存键**：换键等于每次
   * 拖框都重跑整页（5~30s），而逐格判盖住只让那一个框重擦。
   *
   * 混合引擎：先对每个可擦框跑一次 dry-run 判据（assessHybridRoute，与逐框擦除同一
   * 份），只有 complex 的框进掩码 / 进 pageRegionIds；平底框一个都不碰，各自逐框走
   * 本地擦除。一个复杂框都没有时连整页请求都不发。
   *
   * 「框外涂白」（eraseWholePageWhiteOutside）开着时，送去的图在这些矩形之外整片涂白，
   * 模型看不到框外画面，也就没有背景可抄（白底对话框不会被它填成背景）；代价是自由
   * 文字 / 网点背景没有参考，模型只会涂白。
   */
  const ensurePageErased = useCallback(async (
    imageId: string
  ): Promise<PageEraseResult | null> => {
    const img = getImage(imageId);
    const url = configRef.current.pythonBackendUrl;
    if (!img || !url) return null;
    const engine = configRef.current.eraseEngine;
    const hybrid = engine === 'hybrid';
    const boxMask = pageBoxMask();
    const whiteOutside = !!configRef.current.eraseWholePageWhiteOutside;
    // 框外保留多少 px 原图（只在涂白下有意义；夹到 0~64，非法值按 0）。
    const keepRing = Math.min(64, Math.max(0, Math.round(configRef.current.eraseWholePageKeepRing ?? 0)));
    const wantKey = pageEraseKey(imageId, img.appliedAsOriginal, img.previewUrl, configRef.current.fluxCanvas ?? 512, boxMask, engine, whiteOutside, whiteOutside ? keepRing : 0);
    const cached = pageErasedRef.current.get(imageId);
    if (cached && cached.key === wantKey) return cached;
    // 混合：这一页已经判过「没有复杂框」→ 不用再探测一遍（见 pageSkipRef）。
    if (hybrid && pageSkipRef.current.get(imageId) === wantKey) return null;
    const inflight = pageRunRef.current.get(imageId);
    if (inflight && inflight.key === wantKey) return inflight.promise;

    const epochAtStart = pageEpochRef.current.get(imageId) ?? 0;
    const run = (async () => {
      // 整页调用期间把本页所有可擦框标成「擦除中」—— 中断按钮的计数如实反映。
      const eligible = getImage(imageId)?.regions.filter(isPageErasable) ?? [];
      eligible.forEach(r => markErasing(r.id));
      try {
        const imageEl = await loadImage(img.previewUrl);
        const imgW = imageEl.naturalWidth;
        const imgH = imageEl.naturalHeight;
        const bubbles = getContextBubbles(img);
        // 混合：只有判成 complex 的框归 FLUX（判不出来按平底处理，与逐框路径一致）。
        let targets = eligible;
        if (hybrid) {
          const verdicts: (EraseAssessment | null)[] = [];
          // 分批并发（每批 6 个）：一页几十个框时别把后端一次打满；顺序与 eligible 一致。
          // 单个框探测抛错只当「判不出来」，绝不拖垮整页。
          for (let i = 0; i < eligible.length; i += 6) {
            const batch = eligible.slice(i, i + 6);
            verdicts.push(...await Promise.all(batch.map(r =>
              assessHybridRoute(imageEl, r, {
                imgW, imgH, contextBubbles: bubbles, pythonBackendUrl: url,
                useTextMask: !!configRef.current.detectionTextMask,
              }).catch(() => null))));
          }
          targets = eligible.filter((_, i) => verdicts[i]?.verdict === 'complex');
          // 一页全是平底框：没有 FLUX 的活可干，别白跑整页；记一笔免得每个框都重探。
          if (targets.length === 0) {
            if ((pageEpochRef.current.get(imageId) ?? 0) === epochAtStart) {
              pageSkipRef.current.set(imageId, wantKey);
            }
            return null;
          }
        }
        const res = await erasePageCanvas(imageEl, {
          imageId,
          appliedAsOriginal: img.appliedAsOriginal,
          previewUrl: img.previewUrl,
          pythonBackendUrl: url,
          allowCpu: configRef.current.fluxAllowCpu,
          fluxCanvas: configRef.current.fluxCanvas ?? 512,
          boxRects: (boxMask || whiteOutside)
            ? targets.map(r => resolveEraseRect(r, bubbles, imgW, imgH))
            : undefined,
          boxMask,
          whiteOutside,
          keepRing: whiteOutside ? keepRing : 0,
          boxRegionIds: hybrid ? targets.map(r => r.id) : undefined,
          engine,
        });
        // 期间这一页被作废过（重新擦除 / 撤回擦除后再点擦除）：这份结果一律不写
        // 缓存，下一次擦除会重跑整页（调用方照常拿它合成这一格）。
        if (res && (pageEpochRef.current.get(imageId) ?? 0) === epochAtStart) {
          pageErasedRef.current.set(imageId, res);
        }
        return res;
      } finally {
        // 没交给 recomposite 的框自己清掉（交给它的由 recompositeRegion 的 finally 清）。
        eligible.forEach(r => clearErasing(r.id));
      }
    })();
    pageRunRef.current.set(imageId, { key: wantKey, promise: run });
    try {
      return await run;
    } finally {
      const cur = pageRunRef.current.get(imageId);
      if (cur?.promise === run) pageRunRef.current.delete(imageId);
    }
  }, [getImage, markErasing, clearErasing, pageBoxMask]);

  /**
   * 有效重绘场景：本框覆盖 ?? 全局默认场景。
   * 已完成的框用**完成时**的场景（effectiveIntentOf），不跟随当前默认场景。
   */
  const intentOf = useCallback((r: Region): RedrawIntent =>
    effectiveIntentOf(r, configRef.current.defaultRedrawIntent ?? 'translate', configRef.current.enableMangaMode), []);

  /**
   * 擦除底图的持久化适配器（见 EraseCachePersist）。
   *
   * 泛洪擦除一次要跑完整条像素管线（后端不可用时是主线程同步算法，秒级），而结果
   * 只跟「图片 + 底图变体 + 框几何 + ROI」有关 —— 会话恢复出来的图库这些全都一样，
   * 所以把上次的结果落盘复用，重开编辑器不必再泛洪一遍。
   *
   * 只在开着「会话持久化」时启用：关掉时图库本来就不会恢复，imageId 每次都是新的，
   * 写了也永远不会被读到（白占空间）。
   */
  const buildErasePersist = useCallback((
    imageId: string,
    appliedAsOriginal: boolean
  ): EraseCachePersist | undefined => {
    if (!configRef.current.enableSessionPersistence) return undefined;
    // 持久键包含底图变体：应用为原图之后像素变了，旧结果不能再用。
    const keyOf = (regionId: string, geomKey: string) =>
      `${imageId}|${appliedAsOriginal ? 'applied' : 'src'}|${regionId}|${geomKey}`;
    return {
      load: async (regionId, geomKey) => {
        // 读不到 / 读坏了都只是「这次重新擦」：绝不让缓存问题打断合成。
        try {
          const rec = await loadEraseRecord(keyOf(regionId, geomKey));
          if (!rec) return null;
          // 每个会话一份新的 Object URL（老的已随上次会话消失），解码仍由调用方懒做。
          return {
            geomKey,
            url: URL.createObjectURL(rec.blob),
            dx: rec.dx,
            dy: rec.dy,
            w: rec.w,
            h: rec.h,
            textColor: rec.textColor,
            bgColor: rec.bgColor,
          };
        } catch (e) {
          console.warn('[erase-cache] 恢复失败，将重新擦除', e);
          return null;
        }
      },
      save: (regionId, entry, blob) => {
        void saveEraseRecord({
          key: keyOf(regionId, entry.geomKey),
          imageId,
          regionId,
          blob,
          dx: entry.dx,
          dy: entry.dy,
          w: entry.w,
          h: entry.h,
          textColor: entry.textColor,
          bgColor: entry.bgColor,
          savedAt: Date.now(),
        });
      },
    };
  }, []);

  /**
   * Rebuild the region's patch from its editor fields and write the result
   * into processedImageUrl. Completion semantics:
   *  - Text written (editorText non-empty) → status 'completed': the patch
   *    joins the result view / stitch / download machinery.
   *  - Erase/brush only (no written text) → stays 'pending': an intermediate
   *    state for typesetting, shown ONLY in the editor canvas tab; the AI
   *    pipeline can still pick the region up and overwrite it (AI wins).
   * When nothing remains to composite, restores the region to its un-edited
   * state.
   *
   * `regionOverride` passes the just-committed region state, because
   * imagesRef lags one React commit behind updateImage — without it the
   * first recomposite after a state flip would read the stale editor fields.
   */
  const recompositeRegionInner = useCallback(async (
    imageId: string,
    regionId: string,
    regionOverride?: Region,
    opts?: CompositeOpts
  ): Promise<boolean> => {
    const img = getImage(imageId);
    const region = regionOverride ?? img?.regions.find(r => r.id === regionId);
    if (!img || !region) return false;
    if (isAiOwned(region)) return false;
    const epochAtStart = revertEpochRef.current.get(regionId) ?? 0;

    // 该区域指定了特殊字体（dock 手选 / AI 自动识别 / 会话恢复）时先确保字体
    // 已加载：字体没就位时 canvas 量的是兜底字体的字宽，自动字号会算错、贴图也会
    // 画错。已加载时这里只是一次 Map 查询 + 已 resolve 的 await。
    const regionFontId = fontIdFromStack(region.editorStyle?.fontFamily);
    if (regionFontId) {
      await ensureEditorFontLoaded(regionFontId, configRef.current.pythonBackendUrl)
        .catch(() => { /* 下载失败就用字体栈里的兜底字体，不阻塞编辑 */ });
    }

    // --- timing: last input → debounce → stages → commit → painted frame ----
    const perfKey = `${imageId}|${regionId}`;
    const editedAt = editStampRef.current.get(perfKey);
    editStampRef.current.delete(perfKey);
    const t0 = performance.now();
    let stageAt = t0;
    const stages: string[] = [];
    const onStage = (stage: string) => {
      const now = performance.now();
      if (editorPerfOn()) {
        stages.push(`${stage} ${perfMs(now - stageAt)}ms`);
        editorPerfMark(`editor:${stage}`);
      }
      stageAt = now;
    };

    try {
      const imageEl = await buildEditorBase(img, region);
      onStage('预览解码+底色');
      // 整页擦除：这一格不从整页结果取底图时（AI 重绘气泡里的框）照旧逐框擦。
      let pageUsed = false;
      let pageFanoutKey = '';
      const result = await compositeRegionPatch(
        imageEl,
        region,
        erasedCacheRef.current,
        configRef.current.enableVerticalTextDefault,
        configRef.current.pythonBackendUrl,
        getContextBubbles(img),
        true,
        true,
        configRef.current.editorAutoTextColor,
        onStage,
        buildErasePersist(imageId, !!img.appliedAsOriginal),
        !!configRef.current.detectionTextMask,
        configRef.current.eraseEngine,
        configRef.current.fluxAllowCpu,
        {
          onEraseState: (state) => { if (state === 'start') markErasing(regionId); },
          fluxCanvas: configRef.current.fluxCanvas ?? 512,
          ensurePageBase: (opts?.pageBase ?? pageModeActive()) && !region.aiBubbleBase
            ? async () => {
              const page = await ensurePageErased(imageId);
              // 整页没跑成（失败 / 超时 / 被中断 / 混合下一页复杂框都没有）：纯 FLUX 按
              // 「这一格没擦成」处理（用户选的就是整页）；混合退回逐框 —— 混合本来就承诺
              // FLUX 失败回落本地，整页没跑成不该让这一页一格都擦不掉。
              if (!page) {
                return configRef.current.eraseEngine === 'hybrid'
                  ? { kind: 'uncovered' as const }
                  : null;
              }
              const iw = imageEl instanceof HTMLImageElement ? imageEl.naturalWidth : imageEl.width;
              const ih = imageEl instanceof HTMLImageElement ? imageEl.naturalHeight : imageEl.height;
              // 混合：这一格不在本次整页的名单里（平底框 / 判据变了）→ 逐框擦。否则一个
              // 平底框的矩形恰好落在邻居复杂框的掩码里，就会拿到 FLUX 的软结果，路由被绕过。
              if (page.pageRegionIds && !page.pageRegionIds.has(region.id)) {
                return { kind: 'uncovered' as const };
              }
              // 方块掩码没盖住这一格**当前**的擦除矩形（框被拖动 / 新增 / 解冻）→ 那块
              // 根本没被重画过，裁整页只会拿到原文（原文 + 译文叠字），退回逐框擦这一格。
              if (page.covered && !pageMaskCovers(page.covered, region, getContextBubbles(img), iw, ih)) {
                return { kind: 'uncovered' as const };
              }
              // 只有「这一页第一次用上整页结果」才 fan-out（见 pageFanoutRef）：
              // 之后改字 / 换字号 / 拖框触发的重合成只是从缓存裁，不能再把全页
              // 的框重排一遍。
              const fanoutKey = `${imageId}|${page.key}`;
              if (!pageFanoutRef.current.has(fanoutKey)) {
                pageUsed = true;
                pageFanoutKey = fanoutKey;
              }
              return { kind: 'page' as const, key: page.key, canvas: page.canvas };
            }
            : undefined,
        }
      );
      // 擦除没擦成（失败 / 超时 / 被「中断擦除」闸门拦下）：这一格回到点击擦除之前
      // 的状态，**整个合成结果都不写回** —— 画面停在点击前的贴图，绝不能出现
      // 「原文 + 译文叠字」却标着已擦除。
      if (result?.eraseFailed) {
        revertErasedRegion(imageId, regionId);
        return false;
      }
      // 整页擦除跑通了：把本页其余可擦的框也标记 + 排队重合成（都从整页缓存裁，
      // 不再发请求）。触发框自己已经在合成中，不重复排队。**一页只做一次** —— 记下
      // 整页键，挡住「合成 → fan-out → 合成」的循环。
      if (pageUsed) {
        pageFanoutRef.current.add(pageFanoutKey);
        applyPageEraseRef.current?.(imageId, regionId);
      }
      // 擦成了（或这一趟根本没发起擦除）：这一格的快照结清。
      eraseSnapshotRef.current.delete(`${imageId}|${regionId}`);
      // 期间这一格发生过回退 → 本次合成结果已经过期（它用的是回退前的 region），作废。
      if ((revertEpochRef.current.get(regionId) ?? 0) !== epochAtStart) return false;
      const url = result?.url ?? null;
      // 自动取色量到的墨色写回区域：本版贴图已经用它画过了（合成器先擦除再
      // 排版），所以这里只是把同一个值落到数据上 —— dock 的色块、画笔预览、
      // 会话持久化因此都能看到它，而且之后再合成时不必依赖擦除缓存。
      const measuredColor = result?.textColor;

      // Publish the resolved font size so the panel can show the auto-fit
      // value as a reference for manual sizing. Keep the record's identity when
      // nothing changed: the dock is memo'd on this prop, so publishing a fresh
      // object on every recomposite would re-render the whole panel.
      setComputedFontSizes(prev => {
        if (result?.fontSize) {
          if (prev[regionId] === result.fontSize) return prev;
          return { ...prev, [regionId]: result.fontSize };
        }
        if (!(regionId in prev)) return prev;
        const next = { ...prev };
        delete next[regionId];
        return next;
      });

      // Only explicitly written text makes the region "final" — the region
      // stays pending until the user confirms text into editorText.
      const hasWrittenText = !!region.editorText?.trim();

      updateImage(imageId, current => ({
        ...current,
        regions: current.regions.map(r => {
          if (r.id !== regionId) return r;
          // 实测墨色只在「不是用户手动钉住的」且确实变了的时候写回，避免每次
          // 合成都造一个新 region 对象（dock / 画笔预览会跟着白重建一遍）。
          const base = measuredColor
            && r.editorStyle?.colorSource !== 'manual'
            && r.editorStyle?.color !== measuredColor
            ? {
                ...r,
                editorStyle: {
                  ...r.editorStyle,
                  color: measuredColor,
                  outlineColor: undefined,
                  outlineWidth: undefined,
                  colorSource: 'auto' as const,
                },
              }
            : r;
          if (url && result) {
            // 老会话兜底：还没迁出独立底图槽（aiEraseBaseUrl）时，processedImageUrl
            // 可能是 AI「擦除」产物的唯一副本 —— 释放它等于把底图也删了。
            const keepAsBase = base.aiErasedBase && !base.aiEraseBaseUrl && !base.editorComposited;
            if (base.processedImageUrl && base.processedImageUrl !== url && !keepAsBase) {
              releaseObjectURL(base.processedImageUrl);
            }
            return {
              ...base,
              processedImageUrl: url,
              // 本框贴着 AI「擦除」产物时，即使现在没有字也仍然是"AI 已产出"：
              // 冻结翻译只是把译文撤出来，画面（那张干净底图）还在。
              status: (hasWrittenText || !!eraseBaseUrlOf(base)) ? ('completed' as const) : ('pending' as const),
              editorComposited: true,
              patchMarginX: result.marginXPct,
              patchMarginY: result.marginYPct,
              anchorX: base.x,
              anchorY: base.y,
              anchorWidth: base.width,
              anchorHeight: base.height,
            };
          }
          // Nothing left to composite: revert only patches WE produced.
          // 但绝不能顺手删掉 AI「擦除」产物 —— 冻结翻译 / 清空文字时它是这格的
          // 画面本体，只有 AI 重绘 / 手动修补页上那个 ↺ 重置按钮才能丢掉它。
          if (base.editorComposited && !eraseBaseUrlOf(base)) {
            if (base.processedImageUrl) releaseObjectURL(base.processedImageUrl);
            return {
              ...base,
              processedImageUrl: undefined,
              status: 'pending' as const,
              editorComposited: false,
              patchMarginX: undefined,
              patchMarginY: undefined,
            };
          }
          return r;
        }),
      }));

      // 首帧已经用黑字白边出图了。检测没给色、又没走过擦除的框（手画框 / 旧
      // 会话）在后台补一次取色：拿到墨色再写回样式并重建这一格，期间文字
      // 立即可见，只有颜色会稍后跳变一次，不再让用户盯着空白等 /erase。
      const inkCfg = configRef.current;
      const hasMeasuredInk = region.editorStyle?.colorSource === 'auto'
        && !!region.editorStyle.color
        && region.editorStyle.color !== '#000000'
        && region.editorStyle.color !== '#ffffff';
      if (inkCfg.editorAutoTextColor && inkCfg.pythonBackendUrl
          && !region.inkColor && !region.editorErased && !hasMeasuredInk
          && region.editorStyle?.colorSource !== 'manual') {
        const geom = `${region.x},${region.y},${region.width},${region.height}`;
        const inkKey = `${imageId}|${regionId}|${geom}`;
        if (!inkFetchRef.current.has(inkKey)) {
          inkFetchRef.current.add(inkKey);
          const imgW = imageEl instanceof HTMLImageElement
            ? imageEl.naturalWidth : imageEl.width;
          const imgH = imageEl instanceof HTMLImageElement
            ? imageEl.naturalHeight : imageEl.height;
          void (async () => {
            try {
              const color = await measureRegionInk(imageEl, region, {
                imgW, imgH,
                contextBubbles: getContextBubbles(img),
                pythonBackendUrl: inkCfg.pythonBackendUrl,
                useTextMask: !!inkCfg.detectionTextMask,
              });
              if (!color) return;
              // 取色回来时框可能已被删 / 拖动 / 改成手动色 / 开关被关掉。
              const cur = getImage(imageId)?.regions.find(r => r.id === regionId);
              if (!cur || !configRef.current.editorAutoTextColor
                  || cur.editorStyle?.colorSource === 'manual'
                  || `${cur.x},${cur.y},${cur.width},${cur.height}` !== geom) return;
              updateEditorRegion(imageId, regionId, {
                editorStyle: {
                  ...cur.editorStyle,
                  color,
                  outlineColor: undefined,
                  outlineWidth: undefined,
                  colorSource: 'auto' as const,
                },
              }, { debounceMs: 0 });
            } catch {
              // 量不到就保持黑字白边，不打断编辑。
            }
          })();
        }
      }

      // --- timing: state written → ~first painted frame ---------------------
      // Two rAFs ≈ React commit + the browser decoding the new patch blob and
      // painting it (an approximation — the decode can land one frame later).
      onStage('写回状态');
      if (editorPerfOn()) {
        const commitAt = performance.now();
        const label = `${img.file?.name ?? ''}#${regionId.slice(0, 6)}`;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const paintedAt = performance.now();
          const wait = editedAt !== undefined ? `${perfMs(t0 - editedAt)}ms` : '—(非防抖路径)';
          console.log(
            `[editorPerf] ${label} | 输入→合成 ${wait} | ` +
            `合成 ${perfMs(commitAt - t0)}ms [${stages.join(', ')}] | ` +
            `提交→上屏 ${perfMs(paintedAt - commitAt)}ms | ` +
            `总计 ${perfMs(paintedAt - (editedAt ?? t0))}ms`
          );
        }));
      }
      return true;
    } catch (e: any) {
      console.error('Editor composite failed', e);
      setErrorMsg('Editor composite failed: ' + (e?.message || e));
      return false;
    }
  }, [getImage, updateImage, setErrorMsg, buildErasePersist, markErasing, revertErasedRegion, pageModeActive, ensurePageErased]);

  /**
   * 对外入口：不管这一趟怎么收场（早退 / 抛错 / 成功），都把这一格从「擦除中」里
   * 摘掉 —— 涂抹 / 重新擦除这些路径是直接 await 它的，没有 runRecomposite 那一层。
   * 返回这一趟有没有擦成（擦除失败 / 被中断 / 合成抛错都是 false）。
   */
  const recompositeRegion = useCallback(async (
    imageId: string,
    regionId: string,
    regionOverride?: Region,
    opts?: CompositeOpts
  ): Promise<boolean> => {
    try {
      return await recompositeRegionInner(imageId, regionId, regionOverride, opts);
    } finally {
      clearErasing(regionId);
    }
  }, [recompositeRegionInner, clearErasing]);

  /** Run one composite, tracking the region as "compositing" while it runs. */
  const runRecomposite = useCallback((
    imageId: string,
    regionId: string,
    regionOverride?: Region,
    opts?: CompositeOpts
  ) => {
    const key = `${imageId}|${regionId}`;
    compositedAtRef.current.set(key, performance.now());
    compositingRef.current.add(key);
    void recompositeRegion(imageId, regionId, regionOverride, opts).finally(() => compositingRef.current.delete(key));
  }, [recompositeRegion]);

  /**
   * Schedule a recomposite for one region.
   *
   * Trailing edge (as before): edits within `delay` of each other collapse into
   * one composite, so continuous typing costs a single pass on the final text.
   * It reads the region back from the store, which is correct there because the
   * timer always fires after React committed the update.
   *
   * Leading edge: an ISOLATED edit — nothing composited recently, nothing in
   * flight — runs immediately, so "change one character / press ± once and
   * stop" does not wait for a window that has nothing to coalesce. Because it
   * runs BEFORE React commits, the caller MUST pass the updated region as
   * `regionOverride` (that is what the store will hold a moment later);
   * otherwise the composite re-renders the previous content.
   */
  const scheduleRecomposite = useCallback((
    imageId: string,
    regionId: string,
    delay = RECOMPOSITE_DEBOUNCE_MS,
    regionOverride?: Region,
    opts?: CompositeOpts
  ) => {
    const key = `${imageId}|${regionId}`;
    // Timing: remember when the user touched this box, so the composite can
    // report the full "input → painted" latency (see recompositeRegion).
    editStampRef.current.set(key, performance.now());
    const pending = debounceRef.current.get(key);
    const idleFor = performance.now() - (compositedAtRef.current.get(key) ?? -Infinity);
    if (!pending && !compositingRef.current.has(key) && idleFor >= delay) {
      runRecomposite(imageId, regionId, regionOverride, opts);
      return;
    }
    if (pending) clearTimeout(pending);
    const fire = () => {
      debounceRef.current.delete(key);
      // Never overlap composites for one region — re-queue briefly instead.
      if (compositingRef.current.has(key)) {
        debounceRef.current.set(key, setTimeout(fire, 40));
        return;
      }
      // Post-commit: read the (newer) region back instead of a stale override.
      runRecomposite(imageId, regionId, undefined, opts);
    };
    debounceRef.current.set(key, setTimeout(fire, delay));
  }, [runRecomposite]);

  // Rebase editor patches that were baked before their AI bubble base
  // completed (or before the bubble was re-redrawn): the stale patch still
  // carries original pixels and would cover the AI redraw. One recomposite
  // per (region, bubble patch URL) pair — the guard map breaks the
  // update → effect → recomposite → update loop.
  const aiBaseRebasedRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    for (const img of images) {
      for (const r of img.regions) {
        if (!r.aiBubbleBase || !r.editorComposited) continue;
        const bubble = findCoveringCompletedBubble(img.regions, r);
        if (!bubble?.processedImageUrl) continue;
        if (aiBaseRebasedRef.current.get(r.id) === bubble.processedImageUrl) continue;
        aiBaseRebasedRef.current.set(r.id, bubble.processedImageUrl);
        void recompositeRegion(img.id, r.id);
      }
    }
  }, [images, recompositeRegion]);

  // 老会话 / 老路径迁移：把「贴图上就是干净底图」的框补成真正的擦除底图框。
  // 两类：
  //  1) aiErasedBase 已打但没有独立底图槽（本版本之前，AI「擦除」产物只存在
  //     processedImageUrl 里）→ 趁还没被编辑器合成（贴图仍是干净底图）复制一份；
  //     已经合成过的框救不回来（底图里已经有字了），只能重置后重跑一次擦除。
  //  2) 场景是「擦除」且已完成、又不是编辑器合成出来的 —— 手动修补工坊粘回来的
  //     干净底图就是这一类（老版本回填时没写 aiErasedBase，于是被当成 AI 独占
  //     只读、解冻不了）。这里补上标记，之后就能排版 / 解冻填入。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const img of imagesRef.current) {
        for (const r of img.regions) {
          const isEraseProduct =
            (r.aiErasedBase && !r.aiEraseBaseUrl) ||
            (!r.aiErasedBase && !r.editorComposited && r.status === 'completed' && intentOf(r) === 'erase');
          if (!isEraseProduct) continue;
          if (r.editorComposited || !r.processedImageUrl) continue;
          const url = await cloneObjectUrl(r.processedImageUrl);
          if (!url) continue;
          if (cancelled) { releaseObjectURL(url); return; }
          updateImage(img.id, current => ({
            ...current,
            regions: current.regions.map(x =>
              x.id === r.id && !x.aiEraseBaseUrl && !x.editorComposited
                ? { ...x, aiErasedBase: true, editorErased: false, aiEraseBaseUrl: url }
                : x),
          }));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [images, updateImage, intentOf]);

  // AI「擦除」场景产出干净底图后，编辑器这边自动接手。三件事必须在**同一个
  // effect、同一次合成**里做完：
  //  1. 自动解冻 —— 该框若挂着 held-back 译文，底图已经没有原文，直接放出来排版
  //     （不泛洪擦除、不会和图上文字重叠）；
  //  2. 作废会盖住这张干净底图的编辑器图层（泛洪擦除 editorErased / 画笔层）；
  //  3. 已有 editorText 的，把文字排到 AI 抹干净的底图上（合成器用 aiErasedBase
  //     作底图并跳过擦除）。
  //
  // 为什么必须合并成一个 effect：以前 1+3 一个、2 另一个，各自拿「本批 commit 的
  // 快照」整块覆盖这一格 —— 解冻刚写进 store 的 editorText 会被另一个 effect 的
  // 清图层写入抹掉（症状：只擦了文字、没有台词，而且「已接手」的键已经记下，再也
  // 不会重试）；两者的 recomposite 还会互抢：先发起的那次若最后落地，就把没字的
  // 贴图盖回来了。
  //
  // 写回一律走**字段级补丁**（updater 里只改自己那几个字段），同一批 commit 里
  // 编辑器写的别的字段（译文、字色…）因此不会被快照覆盖。
  // 「已接手」的键用底图 URL：合成会换掉 processedImageUrl，用它当键会漏判/重复判；
  // 键也保证用户此后手动重新冻结的决定不会被再次覆盖。
  const erasedBaseCompositedRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    for (const img of images) {
      for (const r of img.regions) {
        if (!r.aiErasedBase) continue;
        // 底图用独立槽里的那一份（见 eraseBaseUrlOf）。
        const baseUrl = eraseBaseUrlOf(r);
        const alreadyHandled = !!baseUrl && erasedBaseCompositedRef.current.get(r.id) === baseUrl;

        // 1) 解冻填入：有独立底图槽、挂着冻结译文、还没排字。
        const canUnfreeze = !alreadyHandled && !!baseUrl
          && !!r.editorFrozenText?.trim() && !r.editorText?.trim();
        // 2) 清图层：编辑器擦除会盖住 AI 抹干净的底图，**不限次数** —— 用户之后
        //    又擦了一次，照样要清掉。
        const needsLayerCleanup = !!r.editorErased;
        // 3) 已有文字、但还没排到**这张**底图上 → 重排一次。
        //    刻意不看 editorComposited：贴图换成 AI 干净底图之后，旧的那张合成结果
        //    已经作废（图上文字没了），而 editorComposited 仍然是 true —— 以前正是
        //    这个条件让「之前合成过的框」永远不再重排，表现为「只擦了字、没台词」。
        //    「是否已经接手过」由上面的 baseUrl 键判断，不会来回自激。
        const needsTypeset = !alreadyHandled && !!baseUrl && !!r.editorText?.trim();

        if (!canUnfreeze && !needsLayerCleanup && !needsTypeset) continue;
        if (baseUrl) erasedBaseCompositedRef.current.set(r.id, baseUrl);

        // 合成用的那一版（effect 快照 + 本次改动）。写回不用它，见下面的字段级补丁。
        const patched: Region = {
          ...r,
          ...(canUnfreeze
            ? { editorText: r.editorFrozenText, editorFrozenText: undefined }
            : {}),
          // 底图是 AI 擦出来的干净图，不需要再泛洪擦除。
          ...(needsLayerCleanup ? { editorErased: false } : {}),
        };

        updateImage(img.id, current => ({
          ...current,
          regions: current.regions.map(x => {
            if (x.id !== r.id || !x.aiErasedBase) return x;
            // 解冻用**当前**的冻结译文（本轮可能刚被翻译写进来），不用快照里的。
            const unfreeze = canUnfreeze && !x.editorText?.trim() && !!x.editorFrozenText?.trim();
            if (!unfreeze && !needsLayerCleanup) return x;
            return {
              ...x,
              ...(unfreeze
                ? { editorText: x.editorFrozenText, editorFrozenText: undefined }
                : {}),
              ...(needsLayerCleanup ? { editorErased: false } : {}),
            };
          }),
        }));
        void recompositeRegion(img.id, r.id, patched);
      }
    }
  }, [images, recompositeRegion, updateImage]);

  // 气泡框 ⇄ 文字框共享完成状态：气泡内的 text_bubble 全部完成 → 气泡完成；
  // 有一个被重置 → 气泡回到 pending（见 syncBubbleStatuses 的升降级规则）。
  // 两个工作流因此看到同一个"已完成"：编辑器嵌字完成后，AI 重绘里那颗泡泡不
  // 再是待处理目标（管线只挑 pending / failed），也就不会被重画覆盖。
  // 只在状态确实变了时才写回（无变化返回 null），images → effect →
  // updateImage → images 因此不会自激。
  useEffect(() => {
    for (const img of images) {
      if (!syncBubbleStatuses(img.regions)) continue;
      updateImage(img.id, current => {
        // Recompute on the live state: updateImage may run against a newer
        // commit than the one this effect rendered from.
        const synced = syncBubbleStatuses(current.regions);
        return synced ? { ...current, regions: synced } : current;
      });
    }
  }, [images, updateImage]);

  // AI「擦除」产物 vs 编辑器的擦除缓存：本框拿到 AI 抹干净的底图后，编辑器那份
  // 泛洪擦除结果就作废了（合成器对 aiErasedBase 根本不会再擦）。
  // 这里**只丢缓存、不写任何状态** —— 清图层与自动解冻由上面那个「擦除底图接手」
  // effect 负责；以前这一步是连同状态一起写的，用的却是本批 commit 的快照，会把
  // 解冻刚写进去的 editorText 整块覆盖掉（「只擦了字、没台词」的根因之一）。
  useEffect(() => {
    for (const img of images) {
      for (const r of img.regions) {
        if (!r.aiErasedBase) continue;
        if (!erasedCacheRef.current.has(r.id)) continue;
        dropErasedCache(r.id);
      }
    }
  }, [images, dropErasedCache]);

  /**
   * Merge editor field updates into a region and schedule a recomposite.
   *
   * `opts.debounceMs` overrides the wait before that recomposite: typing wants
   * the long window (every keystroke restarts it, so nothing composites until
   * the user pauses), while discrete actions want the short one — see
   * DISCRETE_RECOMPOSITE_DEBOUNCE_MS.
   */
  /**
   * 整页擦除跑通之后：把本页**其余**可擦的框也换成整页结果 —— 没擦过的标记
   * `editorErased`（走 mergeEditorUpdates，逐框记快照，失败也能回退），已经逐框擦过
   * 的丢掉逐框缓存（整页模式下全页文字框都用整页结果）。
   * 全部从整页缓存裁，不再发请求。触发框自己已经在合成中，不重复排队。
   */
  const applyPageErase = useCallback((imageId: string, triggerRegionId: string) => {
    const img = getImage(imageId);
    if (!img) return;
    const nextById = new Map<string, Region>();
    const resync: string[] = [];
    for (const r of img.regions) {
      if (r.id === triggerRegionId || !isPageErasable(r)) continue;
      if (r.editorErased) {
        dropErasedCache(r.id);
        resync.push(r.id);
        continue;
      }
      const next = mergeEditorUpdates(r, { editorErased: true });
      nextById.set(r.id, next);
      recordEraseSnapshot(imageId, r, next);
    }
    if (nextById.size > 0) {
      updateImage(imageId, current => ({
        ...current,
        regions: current.regions.map(r => nextById.get(r.id) ?? r),
      }));
    }
    for (const [id, next] of nextById) scheduleRecomposite(imageId, id, 0, next);
    for (const id of resync) scheduleRecomposite(imageId, id, 0);
  }, [getImage, updateImage, dropErasedCache, recordEraseSnapshot, scheduleRecomposite]);

  useEffect(() => { applyPageEraseRef.current = applyPageErase; }, [applyPageErase]);

  const updateEditorRegion = useCallback((
    imageId: string,
    regionId: string,
    updates: EditorFieldUpdates,
    opts?: { debounceMs?: number }
  ) => {
    const target = getImage(imageId)?.regions.find(r => r.id === regionId);
    if (target && isAiOwned(target)) return;
    // 撤回擦除（editorErased: false）—— 这一版擦除结果不要了，缓存一并丢弃，
    // 之后再点擦除就会重新请求后端。缓存不能等几何变化才失效，见上。
    if (updates.editorErased === false) dropErasedCache(regionId);
    // The region as it will look once this update commits. It is handed to
    // scheduleRecomposite because the leading-edge composite may run before
    // React commits, and reading the store back at that point would compose the
    // PREVIOUS content (the "picture is one edit behind" bug).
    const nextRegion = target ? mergeEditorUpdates(target, updates) : undefined;
    // 显式「擦除原文」：放行中断闸门 + 记快照（失败 / 中断时按它回退）。
    if (updates.editorErased === true && target && nextRegion) {
      resumeErase();
      recordEraseSnapshot(imageId, target, nextRegion);
    }
    updateImage(imageId, img => ({
      ...img,
      regions: img.regions.map(r => (r.id === regionId ? mergeEditorUpdates(r, updates) : r)),
    }));
    // 框内面板的单框擦除只擦这一格：整页模式下也不跑整页、不 fan-out
    // （整页只留给右侧面板的「擦除本页 / 重新擦除」）。
    scheduleRecomposite(imageId, regionId, opts?.debounceMs, nextRegion,
      updates.editorErased === true ? { pageBase: false } : undefined);
  }, [getImage, updateImage, scheduleRecomposite, dropErasedCache, resumeErase, recordEraseSnapshot]);

  /**
   * 批量编辑：对一批框施加同一套 editor 字段更新（多选面板用）。
   *
   * 与单框的 updateEditorRegion 同一套规则，只是"更新内容"由调用方按每个框的
   * **当前值**现算 —— 字号步进这类操作必须按各自的基准走（一个框 20px、另一个
   * 30px，一起 +5 应该是 25 / 35，不是统一成某一个值）。`buildUpdates` 返回
   * null / {} 表示这一框跳过（例如字号已到边界）。
   *
   * AI 独占框一律跳过（与单框路径同一规则）；每个被改动的框单独排队合成。
   * 返回实际改动的框数（0 = 什么都没做，调用方据此决定是否提示）。
   */
  const updateEditorRegions = useCallback((
    imageId: string,
    regionIds: string[],
    buildUpdates: (region: Region) => EditorFieldUpdates | null,
    opts?: { debounceMs?: number }
  ): number => {
    const img = getImage(imageId);
    if (!img || regionIds.length === 0) return 0;
    const idSet = new Set(regionIds);
    const nextById = new Map<string, Region>();
    /** 这次更新把擦除打开的框 —— 批量擦除是框级动作，整页模式下也逐框擦。 */
    const erasedIds = new Set<string>();
    for (const r of img.regions) {
      if (!idSet.has(r.id) || isAiOwned(r)) continue;
      const updates = buildUpdates(r);
      if (!updates || Object.keys(updates).length === 0) continue;
      // 撤回擦除（editorErased: false）与单框路径一样要丢掉擦除缓存。
      if (updates.editorErased === false) dropErasedCache(r.id);
      const next = mergeEditorUpdates(r, updates);
      // 批量「擦除原文」：放行中断闸门 + 逐框记快照。
      if (updates.editorErased === true) {
        resumeErase();
        recordEraseSnapshot(imageId, r, next);
        erasedIds.add(r.id);
      }
      nextById.set(r.id, next);
    }
    if (nextById.size === 0) return 0;
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => nextById.get(r.id) ?? r),
    }));
    // 每个框单独排队合成（防抖键是 imageId|regionId，互不影响）。
    for (const [id, nr] of nextById) {
      scheduleRecomposite(imageId, id, opts?.debounceMs, nr,
        erasedIds.has(id) ? { pageBase: false } : undefined);
    }
    return nextById.size;
  }, [getImage, updateImage, scheduleRecomposite, dropErasedCache, resumeErase, recordEraseSnapshot]);

  /** Drop the per-region erase cache + any pending composite (region deleted). */
  const dropRegionCache = useCallback((imageId: string, regionId: string) => {
    dropErasedCache(regionId);
    clearErasing(regionId);
    eraseSnapshotRef.current.delete(`${imageId}|${regionId}`);
    const key = `${imageId}|${regionId}`;
    const timer = debounceRef.current.get(key);
    if (timer) {
      clearTimeout(timer);
      debounceRef.current.delete(key);
    }
  }, [dropErasedCache, clearErasing]);

  // ── 涂抹擦除（主画布手动补涂） ──────────────────────────────────────
  //
  // 掩码漏掉的字任何引擎都擦不掉（FLUX 只重画掩码内的像素），所以给用户一支
  // 直接画在图上的笔：松手即把这一笔并进受影响框的 Region.manualEraseMask，
  // 丢缓存重擦；落在所有框之外的部分自动补一个框。
  //
  // 提交走一条串行队列：FLUX 一框 5.5s，并发提交会把后端堵死。
  const strokeStackRef = useRef<ManualStrokeEntry[]>([]);
  const strokeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [erasePaintPending, setErasePaintPending] = useState(0);

  const runManualEraseStroke = useCallback(async (stroke: ManualEraseStroke) => {
    // 整页擦除模式不看手动掩码（整页本来就没有掩码）—— 涂抹直接忽略：涂了没反应，
    // 但不报错、不写掩码、不补框、不入撤销栈。
    if (pageModeActive()) return;
    const img = getImage(stroke.imageId);
    if (!img) return;
    const imgW = stroke.canvas.width;
    const imgH = stroke.canvas.height;
    const { bbox } = stroke;

    // 归属按**框自己的 bbox** 判定，不是擦除 ROI：合成器贴回只取框 bbox
    // （erasedPatchRect），ROI 外扩边距里的涂抹贴不回画面，按 ROI 判定会「涂了没反应」。
    const affected: { region: Region; box: { x1: number; y1: number; x2: number; y2: number } }[] = [];
    for (const r of img.regions) {
      if (r.contextOnly || isAiOwned(r) || r.aiErasedBase) continue;
      const box = regionToPx(r, imgW, imgH);
      if (box.x2 <= bbox.x || box.x1 >= bbox.x + bbox.w
        || box.y2 <= bbox.y || box.y1 >= bbox.y + bbox.h) continue;
      affected.push({ region: r, box });
    }

    const prev = new Map<string, { mask?: RegionTextMask; rev?: number; erased?: boolean; frozenText?: string }>();
    const touched: { id: string; next: Region }[] = [];
    for (const { region } of affected) {
      prev.set(region.id, {
        mask: region.manualEraseMask,
        rev: region.manualEraseRev,
        erased: region.editorErased,
        // 冻结的框被涂到 = 解冻，撤销这一笔时要把译文退回冻结区（见 runManualUndo）。
        frozenText: region.editorFrozenText?.trim() ? region.editorFrozenText : undefined,
      });
      const mask = await mergeManualMask(imgW, imgH, region.manualEraseMask, stroke);
      touched.push({
        id: region.id,
        next: {
          ...region,
          // 冻结的框被涂到 = 解冻：译文回到 editorText（否则会留下「冻结 + 已擦除」——
          // 画面擦了、译文却还压在冻结区）。与单框「擦除」按钮、批量「擦除」同一规则。
          ...(region.editorFrozenText?.trim()
            ? { editorText: region.editorFrozenText, editorFrozenText: undefined }
            : {}),
          editorErased: true,
          manualEraseMask: mask,
          manualEraseRev: (region.manualEraseRev ?? 0) + 1,
        },
      });
    }

    // 框外的部分自动补框（每个连通域一个）。
    const { canvas: leftover, comps } = leftoverComponents(stroke, affected.map(a => a.box));
    const created: Region[] = [];
    for (const comp of comps) {
      const px = bbox.x + comp.x;
      const py = bbox.y + comp.y;
      const x1 = Math.max(0, px - MANUAL_REGION_MARGIN_PX);
      const y1 = Math.max(0, py - MANUAL_REGION_MARGIN_PX);
      const x2 = Math.min(imgW, px + comp.w + MANUAL_REGION_MARGIN_PX);
      const y2 = Math.min(imgH, py + comp.h + MANUAL_REGION_MARGIN_PX);
      const mc = document.createElement('canvas');
      mc.width = Math.max(1, comp.w);
      mc.height = Math.max(1, comp.h);
      const mctx = mc.getContext('2d');
      if (!mctx) continue;
      mctx.fillStyle = '#000';
      mctx.fillRect(0, 0, mc.width, mc.height);
      mctx.drawImage(leftover, comp.x, comp.y, comp.w, comp.h, 0, 0, mc.width, mc.height);
      created.push({
        id: crypto.randomUUID(),
        x: (x1 / imgW) * 100,
        y: (y1 / imgH) * 100,
        width: ((x2 - x1) / imgW) * 100,
        height: ((y2 - y1) / imgH) * 100,
        type: 'rect',
        status: 'pending',
        source: 'manual',
        // 框外文字按「泡外」处理（eraseKindOf 会走 free 分支）。
        detectedClass: 'text_free',
        editorErased: true,
        manualEraseMask: {
          png: canvasToPngBase64(mc),
          rect: {
            x: (px / imgW) * 100,
            y: (py / imgH) * 100,
            w: (comp.w / imgW) * 100,
            h: (comp.h / imgH) * 100,
          },
        },
        manualEraseRev: 1,
      });
    }

    if (touched.length === 0 && created.length === 0) return;

    strokeStackRef.current.push({
      imageId: stroke.imageId,
      prev,
      createdIds: created.map(r => r.id),
      touchedIds: touched.map(t => t.id),
    });
    const entry = strokeStackRef.current[strokeStackRef.current.length - 1];
    // 记快照（失败 / 中断时回退：掩码 / rev / editorErased 还原，自动补的框删掉，
    // 这一笔也从撤销栈摘掉）。
    for (const t of touched) {
      const before = img.regions.find(r => r.id === t.id);
      if (before) recordEraseSnapshot(stroke.imageId, before, t.next, entry);
    }
    for (const r of created) recordEraseSnapshot(stroke.imageId, r, r, entry);

    const nextById = new Map<string, Region>(touched.map(t => [t.id, t.next] as [string, Region]));
    updateImage(stroke.imageId, current => ({
      ...current,
      regions: [...current.regions.map(r => nextById.get(r.id) ?? r), ...created],
    }));

    for (const t of touched) {
      dropErasedCache(t.id);
      await recompositeRegion(stroke.imageId, t.id, t.next);
    }
    for (const r of created) {
      dropErasedCache(r.id);
      await recompositeRegion(stroke.imageId, r.id, r);
    }
  }, [getImage, updateImage, dropErasedCache, recompositeRegion, recordEraseSnapshot]);

  const runManualUndo = useCallback(async (imageId: string) => {
    const stack = strokeStackRef.current;
    let idx = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].imageId === imageId) { idx = i; break; }
    }
    if (idx < 0) return;
    const [entry] = stack.splice(idx, 1);
    const img = getImage(imageId);
    if (!img) return;

    const createdSet = new Set(entry.createdIds);
    const restored = new Map<string, Region>();
    const removed: Region[] = [];
    for (const r of img.regions) {
      if (createdSet.has(r.id)) { removed.push(r); continue; }
      const p = entry.prev.get(r.id);
      if (p) {
        restored.set(r.id, {
          ...r,
          manualEraseMask: p.mask,
          manualEraseRev: p.rev,
          editorErased: p.erased,
          // 这一笔把冻结框解冻了 → 撤销时把译文退回冻结区（没冻过的框一个字都不碰）。
          ...(p.frozenText !== undefined
            ? { editorText: undefined, editorFrozenText: p.frozenText }
            : {}),
        });
      }
    }

    updateImage(imageId, current => ({
      ...current,
      regions: current.regions
        .filter(r => !createdSet.has(r.id))
        .map(r => restored.get(r.id) ?? r),
    }));

    for (const r of removed) {
      dropRegionCache(imageId, r.id);
      if (r.processedImageUrl) releaseObjectURL(r.processedImageUrl);
    }
    for (const [id, next] of restored) {
      const before = img.regions.find(r => r.id === id);
      if (before) recordEraseSnapshot(imageId, before, next);
      dropErasedCache(id);
      await recompositeRegion(imageId, id, next);
    }
  }, [getImage, updateImage, dropErasedCache, dropRegionCache, recompositeRegion, recordEraseSnapshot]);

  const runManualClear = useCallback(async (imageId: string) => {
    const img = getImage(imageId);
    if (!img) return;
    const touched = img.regions.filter(r => r.manualEraseMask);
    if (touched.length === 0) return;
    // 清空之后撤销栈里的旧值已经没有意义了（掩码全没了），整页作废。
    strokeStackRef.current = strokeStackRef.current.filter(e => e.imageId !== imageId);
    const nextById = new Map<string, Region>();
    for (const r of touched) {
      const next: Region = {
        ...r,
        manualEraseMask: undefined,
        manualEraseRev: (r.manualEraseRev ?? 0) + 1,
      };
      nextById.set(r.id, next);
      recordEraseSnapshot(imageId, r, next);
    }
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => nextById.get(r.id) ?? r),
    }));
    for (const [id, next] of nextById) {
      dropErasedCache(id);
      await recompositeRegion(imageId, id, next);
    }
  }, [getImage, updateImage, dropErasedCache, recompositeRegion, recordEraseSnapshot]);

  /** 把一笔（或撤销 / 清空）排进串行队列，返回这一趟跑完的 promise。 */
  const enqueueManualErase = useCallback((job: () => Promise<void>): Promise<void> => {
    // 用户显式动作：放行中断闸门（队列里之前排着的在出队时再各自判一次）。
    resumeErase();
    setErasePaintPending(n => n + 1);
    const run = strokeQueueRef.current
      // 出队时已中断 → 这一笔直接不做（状态一个字都不改）。
      .then(() => (isEraseStopped() ? undefined : job()))
      .catch(e => console.error('涂抹擦除失败', e))
      .finally(() => setErasePaintPending(n => Math.max(0, n - 1)));
    strokeQueueRef.current = run;
    return run;
  }, [resumeErase]);

  const applyManualEraseStroke = useCallback(
    (stroke: ManualEraseStroke) => enqueueManualErase(() => runManualEraseStroke(stroke)),
    [enqueueManualErase, runManualEraseStroke]
  );

  const undoManualEraseStroke = useCallback(
    (imageId: string) => enqueueManualErase(() => runManualUndo(imageId)),
    [enqueueManualErase, runManualUndo]
  );

  const clearManualErase = useCallback(
    (imageId: string) => enqueueManualErase(() => runManualClear(imageId)),
    [enqueueManualErase, runManualClear]
  );

  /** 这一页还能撤销几笔（读 ref，调用方在 images 变化后的重渲染里取）。 */
  const manualUndoDepthOf = useCallback(
    (imageId: string) => strokeStackRef.current.filter(e => e.imageId === imageId).length,
    []
  );

  /**
   * Translate-target picker: every editable text region (text_bubble +
   * text_free + manual boxes) — the AI translates the whole page in one call,
   * so a bubble-only scope would just drop text without saving anything.
   * AI-owned regions are always excluded (their content is final), and so are
   * regions that already hold a translation (editorText typeset / manually
   * typed, or editorFrozenText held back) — re-sending those would burn API
   * quota AND overwrite the user's own edits. A page whose regions are all
   * done therefore yields zero targets and the whole call is skipped.
   * 「AI 判定无文字」的空框同样算已处理（editorText 里存着一枚占位空格，
   * 见 EMPTY_TEXT_MARK）—— 否则这类框永远没有被处理的痕迹，翻译按钮会一直
   * 可按、每点一次都整页重发。To force a re-translation of one box, clear its
   * text first (清空后 editorText 为 ''，即回到未处理)。
   */
  /**
   * 显式选区翻译（「翻译此框」/「翻译选中」）的目标过滤。
   *
   * 与 pickTranslateTargets 同一套排除规则，**只少一条**：不再排除「已经处理过」
   * 的框 —— 用户点这个按钮就是在明确要求翻译 / 重新翻译这几格，已经翻过的必须
   * 重新送一遍（否则「重新翻译」点了等于没点）。
   */
  const pickExplicitTranslateTargets = useCallback((img: UploadedImage, ids: Set<string>): Region[] =>
    img.regions.filter(r => {
      if (!ids.has(r.id)) return false;
      // 翻译不理会「置信度过滤」：见 pickTranslateTargets 的说明。
      if (r.contextOnly) return false;
      if (isAiOwned(r) && intentOf(r) !== 'translate') return false;
      return true;
    }), [intentOf]);

  /**
   * 整页翻译的目标框。
   *
   * **不套用「置信度过滤」阈值** —— 翻译一律按检测下限（0.3）取框，也就是把检测
   * 返回的所有文字框都翻掉。理由：
   *  - 导出成品本来就不含被过滤的框（见 App.resolveResultUrl / stitchImage），
   *    多翻它们不会污染结果；
   *  - 译文是「先备好、随时可用」的资产：用户把某张图的阈值从 0.9 临时降到 0.3
   *    时，那些刚露出来的框已经有译文 / 已嵌字，直接就能用，不必再等一轮翻译。
   */
  const pickTranslateTargets = useCallback((img: UploadedImage): Region[] =>
    img.regions.filter(r => {
      if (r.contextOnly) return false;
      // AI「翻译」意图的完成框也要翻译：译文会 held back（冻结）在编辑器里，不会
      // 和图上 AI 已经画好的中文重叠。其它 AI 独占框（自定义 / 旧版）跳过 ——
      // 它们的内容已经是最终形态。
      if (isAiOwned(r) && intentOf(r) !== 'translate') return false;
      // 「已处理」用存在性判断，不是 trim：AI 判定无文字的空框里存着一个占位
      // 空格（EMPTY_TEXT_MARK），trim 之后同样为空 —— 用 trim 判断的话这些框
      // 永远算未翻译，按钮一直可按、每次点都把整页重发一遍。
      if (isTranslationHandled(r)) return false;
      return true;
    }), [intentOf]);

  /** Stop button: aborts the in-flight translation (single page or batch). */
  const stopTranslation = useCallback(() => {
    translateAbortRef.current?.abort();
  }, []);

  /**
   * Auto-translate one image: a single vision-AI call over all editable
   * regions (annotated full image + numbered skeleton). Every text-bearing
   * region gets a translation; how it lands depends on the AI's freeze flag:
   *  - Normal: source → sourceText (展示用), translation → editorText, region
   *    erased and typeset (status completed).
   *  - Frozen (sfx / stylized lettering / text_free on complex backgrounds):
   *    translation → editorFrozenText only; the original artwork stays
   *    untouched and the region keeps pending status so the AI redraw
   *    pipeline can still pick it up. Manual unfreeze / the 临时预览译文 batch
   *    promote the frozen text into a real typeset patch later.
   * Regions the AI reports as empty (misdetections) are skipped.
   *
   * `outerSignal` is the batch controller's signal when called from
   * translateAllImages; single-page runs create their own controller so the
   * dock's stop button can abort the vision call / gate wait.
   */
  const translateImageRegions = useCallback(async (
    imageId: string,
    outerSignal?: AbortSignal,
    /** Batch-scoped synchronous mirror of the regions this run already
     *  translated. The store commit lags behind updateImage, so the batch's
     *  end-retry hands it in to avoid re-translating a page whose update has
     *  not rendered back into imagesRef yet. Undefined = single-page run. */
    skipRegionIds?: Set<string>,
    /** 只翻这几格（「翻译此框」/「翻译选中」）：给了就用 pickExplicitTranslateTargets
     *  —— 已翻过的框也重新送一遍（重新翻译）。undefined = 整页翻译。 */
    onlyRegionIds?: Set<string>
  ) => {
    const img = getImage(imageId);
    if (!img || busy) return;
    const targets = (onlyRegionIds
      ? pickExplicitTranslateTargets(img, onlyRegionIds)
      : pickTranslateTargets(img)
    ).filter(r => !skipRegionIds?.has(r.id));
    if (targets.length === 0) return;

    // 翻译自带擦除（预擦除整页 + 写回时自动擦除）：用户显式发起，放行中断闸门。
    resumeErase();

    // Batch runs share their controller; single-page runs own one.
    const ownCtrl = outerSignal ? null : new AbortController();
    const signal = outerSignal ?? ownCtrl!.signal;
    if (ownCtrl) translateAbortRef.current = ownCtrl;

    // Mark this page in-flight so the dock locks it while the AI overwrites its
    // regions. `busy` / `translating` are owned by the run driver
    // (translateAllImages / translateSingleImage): under 并发执行 several pages
    // run at once, so resetting them per call here would unlock the whole UI the
    // instant the first page finished, while others are still running.
    markTranslatingImage(imageId, true);
    try {
      const imageEl = await loadImage(img.previewUrl);
      // 擦除判定（默认关）：先把这批框的原文擦一遍，产出一张干净整页当**第二张图**，
      // 让模型在翻译的同时判断每框擦得干不干净 —— 判定完全由模型负责，本地不否决。
      let erasedPage: HTMLCanvasElement | undefined;
      if (configRef.current.enableEraseJudgedFreeze) {
        try {
          if (pageModeActive()) {
            // 整页擦除：直接复用页面缓存（冷页会跑一次整页），不再逐框预擦除。
            erasedPage = (await ensurePageErased(imageId))?.canvas;
          } else {
            erasedPage = await buildErasedPageCanvas(imageEl, targets, {
              imgW: imageEl.naturalWidth,
              imgH: imageEl.naturalHeight,
              contextBubbles: getContextBubbles(img),
              pythonBackendUrl: configRef.current.pythonBackendUrl,
              useTextMask: !!configRef.current.detectionTextMask,
              engine: configRef.current.eraseEngine,
              allowCpu: configRef.current.fluxAllowCpu,
              fluxCanvas: configRef.current.fluxCanvas ?? 512,
              signal,
            });
          }
        } catch (e) {
          // 预擦除整条挂掉不能让翻译跟着挂：退回「不带第二张图」的今天行为。
          console.warn('[翻译] 预擦除失败，本次翻译不带擦除对照图', e);
        }
      }
      // 预擦除期间被停掉：别再往下做标注图（两张整页编码不便宜）。
      if (signal.aborted) return;

      // 复杂度判据（后端 `/erase?dry_run=1`，只跑底色泛洪 + 洞检测，不 inpaint）：
      // 与翻译调用**并行**跑 —— 它只读 ROI 像素、不碰标注图，两边互不影响。
      // runWithConcurrency 永不 reject，判不出来（后端离线 / 老后端不认 dry_run）
      // 的框就只是不在结果里，调用方按「判不出来 → 照常擦除嵌字」处理。
      // FLUX / 混合一律整块擦除、从不按这条判据冻结，本地引擎也只在「AI 判冻结」开关
      // 打开时才会冻（见下方 freezeOnComplex）。其余情况这一趟只剩「给冻结框量实测
      // 底色」一个用途，而那个在点「实测底色平铺」时会现量（见 fillFrozenInImage）——
      // 所以整趟都不发，一页几十个框就省下几十次 /erase 往返。
      const skipAssess = !(configRef.current.enableAiFreezeJudge
        && configRef.current.eraseEngine === 'local');
      const assessPromise = runWithConcurrency(targets, 4, async (r: Region) => ({
        id: r.id,
        result: skipAssess
          ? null
          : await assessRegionErase(imageEl, r, {
            imgW: imageEl.naturalWidth,
            imgH: imageEl.naturalHeight,
            contextBubbles: getContextBubbles(img),
            pythonBackendUrl: configRef.current.pythonBackendUrl,
            useTextMask: !!configRef.current.detectionTextMask,
          }),
      }), signal);

      const { results, terms } = await translateEditorRegions(imageEl, targets, configRef.current, signal, erasedPage);
      const assessments = new Map<string, { verdict: 'flat' | 'complex'; bgColor?: string }>();
      for (const a of await assessPromise) {
        if (a.result) assessments.set(a.id, a.result);
      }

      // Compute post-update region objects up-front (updaters must stay pure,
      // and recomposite needs them explicitly — the store commit lags behind
      // updateImage). fontSize is never touched: undefined means the layout
      // engine auto-fits the new text.
      const translated: Region[] = [];
      const frozen: Region[] = [];
      /** AI 判定「框内没有文字」的框：写入占位空格标记为已处理（EMPTY_TEXT_MARK）。 */
      const emptied: Region[] = [];
      /** 自动识别选中的字体 id：合成前要先从后端取回来。 */
      const neededFontIds = new Set<string>();
      for (const r of targets) {
        const res = results.get(r.id);
        // 模型明确回答「这个框里没有文字」（source 与 zh 都是空串）= 误检/空框。
        // 这是一个**合法的终结答案**，不是失败：往 editorText 写一枚占位空格把
        // 它标成「已处理」，翻译按钮不再一直可按，整批重试也不会反复重发它。
        if (res && !res.source?.trim() && !res.zh?.trim()) {
          emptied.push({ ...r, editorText: EMPTY_TEXT_MARK });
          continue;
        }
        if (!res || !res.zh?.trim()) continue; // 响应不完整 / 模型漏了这个 id
        // AI judges the original's direction and dominant text colour; when
        // it doesn't say, keep the existing style (undefined = layout
        // auto-heuristic / default black). The typeset colour matches the
        // original; the outline is the opposite colour (黑字白边，白字黑边)
        // and outlineWidth stays unset so the layout engine auto-sizes it
        // from the resolved font size.
        const textColor = res.color === 'white' ? '#ffffff' : res.color === 'black' ? '#000000' : undefined;
        // AI 的黑白粗判是优先级最低的一档：手动钉住的色、检测阶段量到的墨色、
        // 以及后台补色已经写回的实测色都不许被它冲掉（否则翻译一次色块就变回
        // 黑）。自动取色关着、或确实没量到色时，才让这档粗判作回落。
        const styleColor = r.editorStyle?.color;
        const pinnedByHand = r.editorStyle?.colorSource === 'manual';
        const hasMeasuredInk = configRef.current.editorAutoTextColor && (
          !!r.inkColor
          || (r.editorStyle?.colorSource === 'auto'
              && !!styleColor
              && styleColor !== '#000000'
              && styleColor !== '#ffffff')
        );
        // 字体自动识别：res.font 为具体字体 id 时覆盖本框字体；空串是「常规
        // 印刷体」——不覆盖，让该框继续跟随全局「编辑器字体」。
        const aiFontStack = res.font ? editorFontStack(res.font) : undefined;
        if (res.font) neededFontIds.add(res.font);
        const style: Region['editorStyle'] = {
          ...r.editorStyle,
          ...(res.vertical === undefined ? {} : { isVertical: res.vertical }),
          ...(textColor && !pinnedByHand && !hasMeasuredInk
            ? { color: textColor, outlineColor: textColor === '#000000' ? '#ffffff' : '#000000', colorSource: 'auto' as const }
            : {}),
          ...(aiFontStack ? { fontFamily: aiFontStack } : {}),
        };
        // AI「翻译」意图已经把这格的中文画进图了：译文一律 held back（冻结），
        // 绝不重新排版 —— 否则会和图上的 AI 文字重叠。
        const isAiTranslated = intentOf(r) === 'translate' && r.status === 'completed' && !r.editorComposited;
        // 冻结判定（**开关打开时**的策略 = 「本地擦不干净就冻结」，不分气泡内外；
        // 开关默认关，见 AppConfig.enableAiFreezeJudge）：
        //  - 技术性必须冻结：AI 已经把中文画进图里（isAiTranslated）/ 底图是 AI
        //    重绘的气泡（aiBubbleBase）—— 再排一遍字会重影；
        //  - 其余只看**本地判据**：dry-run 判成 complex（本地擦除预计擦不干净）→
        //    冻结；判成 flat / 判不出来（后端离线）→ 照常擦除嵌字。
        //  刻意**不**给 text_bubble 开豁免：艺术气泡（渐变 / 网点 / 纹理泡底）里
        //  的文字同样擦不干净，按类别一刀切会把最常见的一类框放过去。
        //  模型的 `freeze` 不再参与 —— 实测它和人的判断偏差太大（该冻的不冻、
        //  不该冻的冻），而 dry-run 的判据与用户最终看到的擦除效果同源。
        //
        //  **FLUX / 混合引擎一律豁免这条本地判据**（全部类别）：FLUX 专治复杂背景，
        //  混合会把复杂框路由给它 —— 再按「本地擦不干净」把它们冻掉，等于 FLUX 永远
        //  碰不到它最擅长的那批框。技术性冻结照旧。
        const assessment = assessments.get(r.id);
        // 「AI 判冻结」总开关（AppConfig.enableAiFreezeJudge，默认关）：关着就不判据冻结，
        // 一律擦除嵌字；技术性冻结照旧。
        const freezeOnComplex = !!configRef.current.enableAiFreezeJudge
          && configRef.current.eraseEngine === 'local';
        const localComplex = freezeOnComplex && assessment?.verdict === 'complex';
        if (localComplex || r.aiBubbleBase || isAiTranslated) {
          // aiBubbleBase forces the frozen landing even when the AI would
          // typeset: the translation is held back (editorFrozenText) so the
          // AI-redrawn bubble stays untouched until the user reveals the
          // text. The frozen branch's field clearing is exactly right here —
          // no erasure/whiteout may touch the AI base.
          frozen.push({
            ...r,
            sourceText: res.source ?? r.sourceText,
            editorFrozenText: res.zh,
            customTranslation: res.zh,
            // 重绘标记：模型给这一格指了场景（艺术字→translate / 普通字体→erase），
            // 之后重绘管线按它分流。
            // 两个前提：① 只在真的给了标记时才写 —— 没给就保持该框原有的值，绝不清空
            // （开关关掉之后，用户以前标好的场景不该被一次翻译抹掉）；② 只给「这次
            // 真的被本地判据冻结」的框写 —— aiBubbleBase / isAiTranslated 的框是
            // **已经画过**的 AI 重绘产物，它们的场景是既成事实，按这次的翻译重新推导
            // 会把编辑器的显示态（已冻结 / 已擦除 / 已完成）带偏。
            ...(localComplex && res.intent ? { redrawIntent: res.intent } : {}),
            // 判据与实测底色一起落库：冻结框批量「实测底色平铺」直接用底色，不必
            // 为了一个颜色再跑一次擦除；面板上也能显示「为什么冻结」。
            eraseVerdict: assessment?.verdict,
            eraseBgColor: assessment?.bgColor,
            // Freeze = pull the translation OUT of the image: drop any
            // previously typeset text / erasure / whiteout so the original
            // artwork is restored untouched.
            editorText: undefined,
            editorErased: false,
            editorWhitedOut: false,
            editorStyle: style,
          });
        } else {
          translated.push({
            ...r,
            sourceText: res.source ?? r.sourceText,
            editorText: res.zh,
            customTranslation: res.zh,
            editorFrozenText: undefined,
            eraseVerdict: assessment?.verdict,
            eraseBgColor: assessment?.bgColor,
            // aiBubbleBase / aiErasedBase：底图已经是 AI 重绘出来的干净图
            // （泡底 / 本框擦除产物），直接把译文排上去，不再泛洪擦除。
            editorErased: r.aiBubbleBase || r.aiErasedBase ? false : true,
            editorStyle: style,
          });
        }
      }
      // Land what this call resolved into the batch mirror right away (译文 +
      // 「无文字」标记), so the end-retry scan counts it as done even before
      // React commits the store.
      if (skipRegionIds) for (const nr of [...translated, ...frozen, ...emptied]) skipRegionIds.add(nr.id);

      // 「AI 判定无文字」的标记必须真正落库：它就是这一格的终结答案。不落库的话
      // 空框没有任何已处理的痕迹，翻译按钮会一直可按、每次点都整页重发。
      if (emptied.length > 0) {
        const marksById = new Map(emptied.map(r => [r.id, r]));
        updateImage(imageId, current => ({
          ...current,
          regions: current.regions.map(r => marksById.get(r.id) ?? r),
        }));
      }

      if (translated.length === 0 && frozen.length === 0) {
        // 每个目标框都被模型明确判为空框 → 合法结果：标记已落地，不报错、不重试。
        const allConfirmedEmpty = targets.every(r => {
          const res = results.get(r.id);
          return !!res && !res.source?.trim() && !res.zh?.trim();
        });
        if (allConfirmedEmpty) {
          console.warn('[translate] 本页目标框均被判定无文字，已标记，跳过');
          return;
        }
        // 否则是「响应不完整」（模型漏了某些框，或给了原文却没给译文）：抛出去
        // 让整批重试再试一轮。已标记的空框不会跟着一起重发。
        throw new Error('AI 没有识别到任何文字（可能全部为空框/误检）');
      }

      // 术语表 v2：上报本页术语（合并进术语树）；glossaryAutoUnify 开着时实现方
      // 会顺手把本页框文本按已选标准译名改写并返回新数组 —— 用它替换原数组，
      // 后续的状态提交 / 合成看到的就是统一后的文本。
      if (onPageTerms && (terms.length > 0 || translated.length + frozen.length > 0)) {
        const unified = onPageTerms(imageId, [...translated, ...frozen], terms);
        const unifiedById = new Map(unified.map(r => [r.id, r]));
        for (let i = 0; i < translated.length; i++) translated[i] = unifiedById.get(translated[i].id) ?? translated[i];
        for (let i = 0; i < frozen.length; i++) frozen[i] = unifiedById.get(frozen[i].id) ?? frozen[i];
      }

      const byId = new Map<string, Region>([...translated, ...frozen].map(nr => [nr.id, nr]));
      updateImage(imageId, current => ({
        ...current,
        regions: current.regions.map(r => byId.get(r.id) ?? r),
      }));
      // 自动识别选中的字体先取回来再合成：字体没就位时 canvas 量不到正确字宽
      // （自动字号会算错），贴图也会先用兜底字体画一遍。个别字体下载失败不阻塞
      // 整批翻译——那几框会落到字体栈里的兜底字体上。
      if (neededFontIds.size > 0) {
        await Promise.all([...neededFontIds].map(id =>
          ensureEditorFontLoaded(id, configRef.current.pythonBackendUrl).catch(e => {
            console.warn(`字体 ${id} 加载失败，相关区域将回退到兜底字体`, e);
          })
        ));
      }

      // Typeset composite per translated region (erasure included), sequential.
      // Note: once the API call has returned, composites always run to
      // completion — the translations are already paid for, and stopping
      // mid-typeset would leave regions with text but no rendered patch
      // (torn state). The stop button therefore only interrupts the network
      // wait (and skips the remaining images in a batch).
      for (const nr of translated) {
        await recompositeRegion(imageId, nr.id, nr);
      }
      // Frozen regions only need a recomposite when a previous patch must be
      // torn down (re-translating a region that was typeset before).
      for (const nr of frozen) {
        if (nr.editorComposited) await recompositeRegion(imageId, nr.id, nr);
      }
    } catch (e: any) {
      // User-stopped (AbortError) is intentional — not an error.
      if (e?.name !== 'AbortError') {
        console.error('Auto translate failed', e);
        setErrorMsg(e?.message || '翻译失败');
      }
    } finally {
      markTranslatingImage(imageId, false);
      if (ownCtrl && translateAbortRef.current === ownCtrl) {
        translateAbortRef.current = null;
      }
    }
  }, [busy, getImage, recompositeRegion, updateImage, setErrorMsg, pickTranslateTargets, pickExplicitTranslateTargets, onPageTerms, markTranslatingImage, resumeErase]);

  /**
   * Manual unfreeze (fix an AI false positive): move the frozen translation
   * into editorText, erase the original and typeset — the regular path.
   * aiBubbleBase / aiErasedBase regions skip the erasure: their base is
   * already text-free (an AI-redrawn bubble, or this box's own AI「擦除」
   * patch), so the flood fill has nothing to do — and must not touch the AI
   * result.
   */
  const unfreezeTranslation = useCallback(async (imageId: string, regionId: string) => {
    const img = getImage(imageId);
    const region = img?.regions.find(r => r.id === regionId);
    if (!img || !region || isImageLocked(imageId)) return;
    if (isAiOwned(region) || !region.editorFrozenText?.trim()) return;
    const next: Region = {
      ...region,
      editorText: region.editorFrozenText,
      editorFrozenText: undefined,
      editorErased: region.aiBubbleBase || region.aiErasedBase ? false : true,
    };
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => r.id === regionId ? next : r),
    }));
    // 解冻会把擦除打开：放行中断闸门 + 记快照（失败 / 中断时退回冻结态）。
    if (next.editorErased) {
      resumeErase();
      recordEraseSnapshot(imageId, region, next);
    }
    // 解冻是单框动作：只擦这一格，整页模式下也不跑整页（见 { pageBase: false }）。
    await recompositeRegion(imageId, regionId, next, { pageBase: false });
  }, [isImageLocked, getImage, recompositeRegion, updateImage, resumeErase, recordEraseSnapshot]);

  /**
   * Manual freeze (the reverse of unfreeze): pull the typeset translation
   * OUT of the image — the translation is held in editorFrozenText and every
   * layer this box painted over the base comes off (erasure / whiteout /
   * brush).
   *
   * 冻结只撤"译文和编辑器自己加的图层"，**不撤 AI 重绘 / 手动修补的产物**：
   * 本框若贴着 AI「擦除」产出的干净底图，冻结后画面就是那张底图，状态仍是
   * 'completed'（合成器保证这一格永远有图）。要丢掉产物只能去那两个页面点框上
   * 的 ↺ 重置。
   *
   * "Restore the original" means EVERY background layer this box put over the
   * artwork comes back off, not just the erasure: the flood-fill erase
   * (editorErased) and the brute-force whiteout (editorWhitedOut). Leaving
   * either behind used to keep a white box on screen after the translation was
   * pulled out, which defeats the point of freezing.
   */
  const freezeTranslation = useCallback(async (imageId: string, regionId: string) => {
    const img = getImage(imageId);
    const region = img?.regions.find(r => r.id === regionId);
    if (!img || !region || isImageLocked(imageId)) return;
    if (isAiOwned(region) || !region.editorText?.trim()) return;
    // Hand the erasure back: the next erase must re-run the backend instead of
    // reusing the cached (pre-freeze) erased base.
    dropErasedCache(regionId);
    const next: Region = {
      ...region,
      editorFrozenText: region.editorText,
      editorText: undefined,
      editorErased: false,
      editorWhitedOut: false,
    };
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => r.id === regionId ? next : r),
    }));
    // Recomposite with nothing left to render → tears the patch down.
    await recompositeRegion(imageId, regionId, next);
  }, [isImageLocked, getImage, recompositeRegion, updateImage, dropErasedCache]);

  /**
   * 重置 one region (the canvas' Reset / Redo button).
   *
   * 语义 = 「把这一格交回 AI 重绘」，落点和 dock 的「冻结翻译」一致：
   *  - 产物消失：贴图丢掉、editorComposited 复位、status 回到 'pending'
   *    （结果视图与拼接都只认 'completed'），于是管线可以重新挑到它；
   *  - 原图复原：擦除（editorErased）、涂白（editorWhitedOut）以及 AI 底图
   *    标记（aiBubbleBase / aiErasedBase）全部撤回 —— 不撤回的话，贴图已经
   *    没了，编辑器却还把它显示成「已擦除」；
   *  - 已嵌的字转为冻结译文（editorText → editorFrozenText），绝不随重置一起
   *    丢掉。原本就挂着 editorFrozenText 的 AI「翻译」产物同理保留。
   *
   * A `bubble` ALSO resets the text_bubble regions it contains: the bubble
   * derives its own completion from them (see syncBubbleStatuses), so resetting
   * only the bubble would be undone by the very next sync pass and the bubble
   * could never be handed back to the AI.
   *
   * The brush layer is deliberately kept — it is background touch-up the user
   * painted, not a generated result. The dropped patch's blob URL is NOT
   * released here: the history entry of the current state shares the very same
   * URL (handleUpdateRegions keeps history[historyIndex].regions in sync), so
   * revoking it would break undo/redo.
   */
  const resetRegion = useCallback((imageId: string, regionId: string) => {
    const img = getImage(imageId);
    const region = img?.regions.find(r => r.id === regionId);
    if (!img || !region || region.status === 'processing') return;
    // Same containment rule the AI pipeline uses to mark aiBubbleBase children.
    const children = region.detectedClass === 'bubble'
      ? findContainedTextRegions(img.regions, region)
      : [];

    /**
     * Back to "nothing generated here yet" + 原图复原 + 已嵌的字转冻结。
     * See the doc comment above for why each flag is dropped.
     */
    const handBack = (r: Region): Region => {
      // 撤回擦除 = 这份结果不要了，缓存一并丢弃（见 dropErasedCache）：之后
      // 再点擦除会重新请求后端，而不是复用"重置前那张"的旧结果。
      if (r.editorErased) dropErasedCache(r.id);
      return {
        ...r,
        status: 'pending' as const,
        processedImageUrl: undefined,
        editorComposited: false,
        patchMarginX: undefined,
        patchMarginY: undefined,
        restoreBoxes: undefined,
        editorErased: false,
        editorWhitedOut: false,
        aiBubbleBase: undefined,
        aiErasedBase: undefined,
        // 擦除产物一起作废（不 release：history 里可能还引用着同一份 blob）。
        aiEraseBaseUrl: undefined,
        // 「AI 判定无文字」的占位空格：重置 = 这一格整个交回 AI，标记一并清掉，
        // 否则它会一直算「已处理」，再也不会被翻译选中。
        ...(r.editorText !== undefined && !r.editorText.trim() ? { editorText: undefined } : {}),
        ...(r.editorText?.trim()
          ? { editorFrozenText: r.editorText, editorText: undefined }
          : {}),
      };
    };

    // A run owns a 'processing' child — never pull it out from under the API.
    const targets = [region, ...children.filter(c => c.status !== 'processing')];
    const nextById = new Map<string, Region>(targets.map(t => [t.id, handBack(t)]));
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => nextById.get(r.id) ?? r),
    }));
  }, [getImage, updateImage, dropErasedCache]);

  /**
   * 硬重置 one region：把整个框回退到「刚检测出来」的干净状态。
   *
   * 与 resetRegion（框上的「交回 AI 重绘」）的区别：resetRegion 会把已嵌的字转成
   * **冻结译文**留下来（不丢用户的字），于是那一格仍然算「已翻译过」—— 用户接着点
   * 「重新翻译」，模型多半还是给同一句 freeze，看起来就像点了没反应。这里连译文一起
   * 清掉：
   *  - 产出：贴图、editorComposited、锚点、patch 边距、状态 → 'pending'；
   *  - 文字：editorText / editorFrozenText / customTranslation / sourceText；
   *  - 画面：editorErased（连擦除缓存）、editorWhitedOut；
   *  - AI 底图与场景：aiBubbleBase / aiErasedBase / aiEraseBaseUrl / redrawIntent；
   *  - 排版样式与重试诊断（editorStyle / retryCount / errorHistory）。
   *
   * 保留「框本身」的属性：几何、检测类别与置信度、文字掩码、三套 tab 提示词 ——
   * 它们不是产出状态，清掉等于把框重新画一遍。
   *
   * Blob URL 一律不 release：history 里可能还引用着同一份（与 resetRegion 同理）。
   */
  const hardResetRegion = useCallback((imageId: string, regionId: string) => {
    const img = getImage(imageId);
    const region = img?.regions.find(r => r.id === regionId);
    if (!img || !region || region.status === 'processing' || isImageLocked(imageId)) return;
    // 擦除缓存与待跑的合成计时器描述的都是「重置前那一次」，一起丢掉。
    dropRegionCache(imageId, regionId);
    const next: Region = {
      ...region,
      status: 'pending',
      processedImageUrl: undefined,
      editorComposited: false,
      anchorX: undefined,
      anchorY: undefined,
      anchorWidth: undefined,
      anchorHeight: undefined,
      patchMarginX: undefined,
      patchMarginY: undefined,
      restoreBoxes: undefined,
      editorText: undefined,
      editorFrozenText: undefined,
      customTranslation: undefined,
      sourceText: undefined,
      editorErased: false,
      editorWhitedOut: false,
      editorWhiteoutFill: undefined,
      editorWhiteoutColor: undefined,
      eraseVerdict: undefined,
      eraseBgColor: undefined,
      aiBubbleBase: undefined,
      aiErasedBase: undefined,
      aiEraseBaseUrl: undefined,
      redrawIntent: undefined,
      editorStyle: undefined,
      retryCount: undefined,
      errorHistory: undefined,
    };
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => (r.id === regionId ? next : r)),
    }));
  }, [getImage, updateImage, dropRegionCache, isImageLocked]);

  /**
   * 冻结框批量处理：整格铺一层底色再排上译文，不再等 AI 重绘。
   *
   * 三种底色（`mode`）：
   *  - 'measured'：后端 dry-run 量到的实测底色（Region.eraseBgColor）。比纯白膏药
   *    自然得多，冻结框首选；量不到时合成器回落纯白。
   *  - 'white' / 'black'：整格涂白 / 涂黑，最粗暴但最确定。
   *
   * **可重复执行**：目标集 = 冻结框 ∪ 本功能已经铺过色的框。所以涂黑之后不满意，
   * 直接再点「全涂白」/「实测底色平铺」就会换色（文字不动）；要整个退回冻结用
   * `unfillFrozenInImage`。
   *
   * 不碰的框：已经正常嵌好字的（它们有自己的擦除结果，铺底色是另一回事）、
   * aiErasedBase（底图已经是 AI 抹干净的图，盖底色反而把它盖掉 —— 那类框逐框
   * 「解冻填入」直接排字更合适）、AI 独占框。
   */
  const fillFrozenInImage = useCallback(async (
    imageId: string,
    mode: 'measured' | 'white' | 'black'
  ) => {
    const img = getImage(imageId);
    if (!img) return;
    const targets = img.regions.filter(r =>
      !r.contextOnly && !isAiOwned(r) && !r.aiErasedBase &&
      (!!r.editorFrozenText?.trim() || (!!r.editorWhitedOut && !!r.editorText?.trim()))
    );
    if (targets.length === 0) return;

    // 「实测底色」缺值时现量一次 —— 翻译阶段没跑过判据的框（老会话、后端离线时冻结
    // 的、几何拖动过的）本来就没有 eraseBgColor，直接用会变成涂白，那正是这个按钮
    // 要避免的事。后端不在线时量不出来，仍回落纯白。
    const measuredColors = new Map<string, string>();
    const backendUrl = configRef.current.pythonBackendUrl;
    if (mode === 'measured' && backendUrl) {
      const missing = targets.filter(r => !r.eraseBgColor);
      if (missing.length > 0) {
        try {
          const imageEl = await loadImage(img.previewUrl);
          const measured = await runWithConcurrency(missing, 4, async (r: Region) => ({
            id: r.id,
            result: await assessRegionErase(imageEl, r, {
              imgW: imageEl.naturalWidth,
              imgH: imageEl.naturalHeight,
              contextBubbles: getContextBubbles(img),
              pythonBackendUrl: backendUrl,
              useTextMask: !!configRef.current.detectionTextMask,
            }),
          }), new AbortController().signal);
          for (const m of measured) {
            if (m.result?.bgColor) measuredColors.set(m.id, m.result.bgColor);
          }
        } catch (e) {
          console.warn('[冻结框] 实测底色量取失败，回落纯白', e);
        }
      }
    }

    const nextList = targets.map(r => ({
      ...r,
      // 冻结框把译文搬上来；已经铺过色的框保持原文（只是换底色）。
      editorText: r.editorText?.trim() ? r.editorText : r.editorFrozenText,
      editorFrozenText: undefined,
      editorWhitedOut: true,
      editorWhiteoutFill: mode,
      editorWhiteoutColor: mode === 'measured'
        ? (r.eraseBgColor ?? measuredColors.get(r.id))
        : undefined,
      // 底色已经盖住整格；擦除只会在不透明的底色下面白跑一次昂贵的泛洪。
      editorErased: false,
    }));
    const byId = new Map<string, Region>(nextList.map(t => [t.id, t]));
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => byId.get(r.id) ?? r),
    }));
    for (const nr of nextList) {
      await recompositeRegion(imageId, nr.id, nr);
    }
  }, [getImage, recompositeRegion, updateImage]);

  /** 冻结框批量处理 on the current image. */
  const fillFrozenImage = useCallback(async (imageId: string, mode: 'measured' | 'white' | 'black') => {
    if (busy) return;
    setBusy(true);
    try {
      await fillFrozenInImage(imageId, mode);
    } finally {
      setBusy(false);
    }
  }, [busy, fillFrozenInImage]);

  /** Batch variant: the same 冻结框批量处理 over every loaded image. */
  const fillFrozenAllImages = useCallback(async (mode: 'measured' | 'white' | 'black') => {
    if (busy) return;
    setBusy(true);
    try {
      for (const img of imagesRef.current) {
        if (img.isSkipped) continue;
        await fillFrozenInImage(img.id, mode);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, fillFrozenInImage]);

  /**
   * 「改回冻结」：把本功能铺过色的框整个退回冻结态 —— 译文搬回 editorFrozenText，
   * 底色与排字全部撤掉、原图复原，状态回到 pending（AI 重绘管线可以重新接手）。
   *
   * 识别是状态式的：editorWhitedOut 只有本功能会设（临时预览已移除），所以
   * 「铺过色 + 有文字」正好就是它的产物 —— 不需要额外记账，也绝不会误伤正常
   * 嵌好字的框（那些 editorWhitedOut 是 false）。
   */
  const unfillFrozenInImage = useCallback(async (imageId: string) => {
    const img = getImage(imageId);
    if (!img) return;
    const targets = img.regions.filter(r =>
      !r.contextOnly && !isAiOwned(r) && !r.aiErasedBase &&
      !!r.editorWhitedOut && !!r.editorText?.trim()
    );
    if (targets.length === 0) return;

    const nextList = targets.map(r => ({
      ...r,
      editorFrozenText: r.editorText,
      editorText: undefined,
      editorWhitedOut: false,
      editorWhiteoutFill: undefined,
      editorWhiteoutColor: undefined,
    }));
    const byId = new Map<string, Region>(nextList.map(t => [t.id, t]));
    updateImage(imageId, current => ({
      ...current,
      regions: current.regions.map(r => byId.get(r.id) ?? r),
    }));
    // 没什么可渲染的了 → 每次合成把贴图拆掉，回到原图。
    for (const nr of nextList) {
      await recompositeRegion(imageId, nr.id, nr);
    }
  }, [getImage, recompositeRegion, updateImage]);

  /** 改回冻结 on the current image. */
  const unfillFrozenImage = useCallback(async (imageId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await unfillFrozenInImage(imageId);
    } finally {
      setBusy(false);
    }
  }, [busy, unfillFrozenInImage]);

  /** Batch variant: the same 改回冻结 over every loaded image. */
  const unfillFrozenAllImages = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      for (const img of imagesRef.current) {
        if (img.isSkipped) continue;
        await unfillFrozenInImage(img.id);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, unfillFrozenInImage]);

  /**
   * 重新擦除（一页）：把这一页所有「编辑器泛洪擦除」过的框的擦除结果作废，重跑
   * 一遍合成 —— 擦除算法改进后（后端 /erase 或本地兜底），用它一次性刷新已有的
   * 旧结果，不必逐框点「撤回擦除 → 再擦除」。
   *
   * 作废走的就是「撤回擦除」那条路：dropErasedCache 把内存缓存与落盘记录一起丢掉，
   * 于是下面的 recompositeRegion 必然重新擦一次 —— 重新请求 /erase、重新量一次
   * 墨色（「自动取色」的字色也跟着更新）。
   *
   * 目标见 isReerasableRegion：AI 重绘的「擦除」产物不在其中。
   */
  const reeraseInImage = useCallback(async (imageId: string) => {
    const img = getImage(imageId);
    if (!img) return;
    // 「只擦除气泡内的文字」：重新擦除同样遵守（见 AppConfig.eraseOnlyInsideBubble）。
    const onlyInsideBubble = !!configRef.current.eraseOnlyInsideBubble;
    const targets = img.regions.filter(r => isReerasableRegion(r, onlyInsideBubble));
    // 用户显式动作：放行中断闸门。
    resumeErase();
    // 整页模式：重新擦除 = 显式要求重跑，这一页的整页缓存一并丢掉（否则只是把
    // 旧整页再裁一遍，看不出任何区别）。第一格合成时重跑整页，其余格命中新缓存。
    invalidatePageErased(imageId);
    for (const r of targets) {
      // 中断之后剩下的框一个都不碰（缓存还没丢、状态也没改，画面停在点击前）。
      if (isEraseStopped()) break;
      dropErasedCache(r.id);
      recordEraseSnapshot(imageId, r, r);
      await recompositeRegion(imageId, r.id);
    }
  }, [getImage, dropErasedCache, recompositeRegion, resumeErase, recordEraseSnapshot, invalidatePageErased]);

  /**
   * 擦除本页（一页）：把这一页**还没擦过**的可擦框擦掉（已擦过的不动，冻结 / AI
   * 框不碰，见 isPendingEraseRegion）。右侧面板在「还有框没擦」时显示的就是它。
   *
   * 整页模式开着时第一格就会跑整页，跑通后 fan-out 把本页其余可擦的框一起标记 +
   * 排队（见 applyPageErase）；纯 FLUX 下整页没跑通就到此为止 —— 再逐框试只会把整页
   * 重跑 N 遍。混合下不这么早收手：整页没跑成 / 这一格是平底框都退回逐框，单格失败
   * 也不影响后面的框。非整页模式逐框擦，单框失败同样不影响后面的框。
   */
  const erasePageInImage = useCallback(async (imageId: string) => {
    const img = getImage(imageId);
    if (!img) return;
    const onlyInsideBubble = !!configRef.current.eraseOnlyInsideBubble;
    const targets = img.regions.filter(r => isPendingEraseRegion(r, onlyInsideBubble));
    if (targets.length === 0) return;
    // 用户显式动作：放行中断闸门。
    resumeErase();
    const pageMode = pageModeActive();
    // 用了框矩形（方块掩码 / 框外涂白，混合恒开）：缓存的整页只在「当时的框」那块有
    // 信息。这次要擦的框里有它没盖住的（框被拖动 / 新增 / 解冻）→ 必须重跑整页，否则
    // 那些框只会各自逐框擦，「擦除本页」就名不副实了。全部盖住时照旧复用缓存，不白跑
    // 一趟。混合只看本次整页名单里的框 —— 名单外的（平底框）本来就该逐框走本地。
    if (pageMode) {
      // 混合：显式点击 = 允许重新探测（之前可能记着「这页没有复杂框」，之后框变了）。
      if (configRef.current.eraseEngine === 'hybrid') pageSkipRef.current.delete(imageId);
      const cached = pageErasedRef.current.get(imageId);
      const covered = cached?.covered;
      if (cached && covered) {
        const imageEl = await loadImage(img.previewUrl);
        const bubbles = getContextBubbles(img);
        const stale = targets.some(r =>
          (!cached.pageRegionIds || cached.pageRegionIds.has(r.id))
          && !pageMaskCovers(covered, r, bubbles, imageEl.naturalWidth, imageEl.naturalHeight));
        if (stale) invalidatePageErased(imageId);
      }
    }
    const markAndComposite = async (r: Region): Promise<boolean> => {
      const next = mergeEditorUpdates(r, { editorErased: true });
      recordEraseSnapshot(imageId, r, next);
      updateImage(imageId, current => ({
        ...current,
        regions: current.regions.map(x => (x.id === next.id ? next : x)),
      }));
      return await recompositeRegion(imageId, next.id, next);
    };
    if (!(await markAndComposite(targets[0]))) return;
    for (const r of targets.slice(1)) {
      // 中断之后剩下的框一个都不碰（状态没改、画面停在点击前）。
      if (isEraseStopped()) break;
      // 每轮重读一次当前状态：fan-out / 上一格的回退可能已经改过这一格。
      const cur = getImage(imageId)?.regions.find(x => x.id === r.id) ?? r;
      if (cur.editorErased) continue;
      const ok = await markAndComposite(cur);
      // 整页模式下一格没擦成 = 整页没跑通，别再逐框重试。混合例外：它本来就允许逐框
      // 回落（FLUX 不行落本地），继续试下一格才不会因为一页复杂框而整页停摆。
      if (!ok && pageMode && configRef.current.eraseEngine !== 'hybrid') break;
    }
  }, [getImage, updateImage, recompositeRegion, resumeErase, recordEraseSnapshot, pageModeActive, pageBoxMask, invalidatePageErased]);

  /** 擦除本页 on the current image. */
  const erasePageImage = useCallback(async (imageId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await erasePageInImage(imageId);
    } finally {
      setBusy(false);
    }
  }, [busy, erasePageInImage]);

  /** 重新擦除 on the current image. */
  const reeraseImage = useCallback(async (imageId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await reeraseInImage(imageId);
    } finally {
      setBusy(false);
    }
  }, [busy, reeraseInImage]);

  /** Batch variant: the same 重新擦除 over every loaded image. */
  const reeraseAllImages = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      for (const img of imagesRef.current) {
        if (img.isSkipped) continue;
        await reeraseInImage(img.id);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, reeraseInImage]);

  /**
   * Shared driver for one translate run: sweep `pickIds()` and, when the sweep
   * ends with pages still holding untranslated boxes (their vision call failed
   * / returned nothing), sweep them again — at most `config.maxRetryRounds`
   * extra rounds. Used by both the 「全部图片」 batch and the 「当前图片」
   * single-page entry, so the end-retry applies to either scope.
   *
   * A run-scoped synchronous mirror (`skipRegionIds`) keeps a box the store has
   * not rendered as done yet from being re-sent (imagesRef lags updateImage).
   *
   * Each page is one vision call, so the sweep runs pages through
   * `runWithConcurrency` honouring 处理选项: 「并发执行」 with `concurrencyLimit`
   * pages in flight at once, 「串行执行」 one page at a time. Timeout per
   * request comes from `config.apiTimeout` (see editorTranslate).
   */
  const runTranslateRounds = useCallback(async (pickIds: () => string[], ctrl: AbortController) => {
    const skipRegionIds = new Set<string>();
    // 整批重试轮数（0 = 关闭），由设置面板配置。
    const endRetryBudget = Math.max(0, configRef.current.maxRetryRounds ?? DEFAULT_MAX_END_RETRY_ROUNDS);
    for (let attempt = 0; ; attempt++) {
      if (ctrl.signal.aborted) break;
      // Re-pick targets every round: boxes still untranslated are swept again.
      const ids = pickIds().filter(id => {
        const img = imagesRef.current.find(i => i.id === id);
        return !!img && pickTranslateTargets(img).some(r => !skipRegionIds.has(r.id));
      });
      if (ids.length === 0) break;
      const cfg = configRef.current;
      const limit = cfg.executionMode === 'serial'
        ? 1
        : Math.max(1, Math.floor(cfg.concurrencyLimit) || 1);
      // runWithConcurrency never rejects: a page that throws is logged and
      // skipped (translateImageRegions already surfaces the error itself), so
      // one bad page can't abort the whole batch.
      await runWithConcurrency(ids, limit, id => translateImageRegions(id, ctrl.signal, skipRegionIds), ctrl.signal, 0);
      if (ctrl.signal.aborted) break;
      if (attempt >= endRetryBudget) break;
    }
  }, [translateImageRegions, pickTranslateTargets]);

  /**
   * Batch variant: translate every loaded image that has editable regions.
   * The sweep runs 串行 or 并发 per 处理选项 (see runTranslateRounds). Per-image
   * failures surface via setErrorMsg but do not abort the batch. One shared
   * AbortController lets the stop button cancel the in-flight requests AND skip
   * the remaining images.
   */
  const translateAllImages = useCallback(async () => {
    if (busy) return;
    const ctrl = new AbortController();
    translateAbortRef.current = ctrl;
    setBusy(true);
    setTranslating(true);
    try {
      // 跳过被标记为跳过的页面：isSkipped 的语义就是「不参与整批处理」
      // （见 types.ts → UploadedImage.isSkipped），与 AI 重绘的整批挑选同源。
      await runTranslateRounds(
        () => imagesRef.current.filter(img => !img.isSkipped).map(img => img.id),
        ctrl
      );
    } finally {
      setBusy(false);
      setTranslating(false);
      setTranslatingImageIds(new Set());
      if (translateAbortRef.current === ctrl) translateAbortRef.current = null;
    }
  }, [busy, runTranslateRounds]);

  /**
   * Single-image variant (作用范围 = 当前图片): same sweep + end-retry as the
   * batch, just scoped to one page. The retry matters here too — a failed
   * vision call leaves the page's boxes untranslated, and without a re-sweep
   * this is the only attempt the user gets.
   */
  const translateSingleImage = useCallback(async (imageId: string) => {
    if (busy) return;
    const ctrl = new AbortController();
    translateAbortRef.current = ctrl;
    setBusy(true);
    setTranslating(true);
    try {
      await runTranslateRounds(() => [imageId], ctrl);
    } finally {
      setBusy(false);
      setTranslating(false);
      setTranslatingImageIds(new Set());
      if (translateAbortRef.current === ctrl) translateAbortRef.current = null;
    }
  }, [busy, runTranslateRounds]);

  /**
   * 「翻译此框」/「翻译选中」：只翻选中的那几格，一次视觉调用。
   *
   * 与整页翻译共用同一条管线（标注图 + JSON 骨架 + 同一套写回：sourceText /
   * editorText / editorFrozenText / 术语表），区别只在目标集 —— 整页用
   * pickTranslateTargets（跳过已翻过的），这里用 pickExplicitTranslateTargets
   * （已翻过的也重来，即「重新翻译」）。
   *
   * 不做整批重试轮：这是用户明确点的一次单页操作，失败了再点一次的成本远低于
   * 悄悄重发一整轮。stop 按钮照常可用（同一个 abortRef）。
   */
  const translateSelectedRegions = useCallback(async (imageId: string, regionIds: string[]) => {
    if (busy || regionIds.length === 0) return;
    const ctrl = new AbortController();
    translateAbortRef.current = ctrl;
    setBusy(true);
    setTranslating(true);
    try {
      await translateImageRegions(imageId, ctrl.signal, undefined, new Set(regionIds));
    } finally {
      setBusy(false);
      setTranslating(false);
      setTranslatingImageIds(new Set());
      if (translateAbortRef.current === ctrl) translateAbortRef.current = null;
    }
  }, [busy, translateImageRegions]);

  /**
   * Called after regions change on the canvas (drag/resize in editor mode):
   * any region whose editor content exists but whose composite anchor no
   * longer matches its geometry gets re-laid-out and re-rendered.
   * `regionsOverride` passes the just-committed region array, because
   * imagesRef lags one React commit behind the canvas' onUpdateRegions.
   */
  const resyncEditedRegions = useCallback((imageId: string, regionsOverride?: Region[]) => {
    const img = getImage(imageId);
    const regions = regionsOverride ?? img?.regions;
    if (!regions) return;
    for (const r of regions) {
      if (isAiOwned(r)) continue;
      if (!regionNeedsComposite(r)) continue;
      const moved =
        r.anchorX === undefined ||
        Math.abs((r.anchorX ?? 0) - r.x) > 0.01 ||
        Math.abs((r.anchorY ?? 0) - r.y) > 0.01 ||
        Math.abs((r.anchorWidth ?? 0) - r.width) > 0.01 ||
        Math.abs((r.anchorHeight ?? 0) - r.height) > 0.01;
      // `r` comes from the just-committed region array: pass it explicitly so an
      // immediate composite can't read the pre-drag geometry back out of the store.
      if (moved) scheduleRecomposite(imageId, r.id, 600, r);
    }
  }, [getImage, scheduleRecomposite]);

  /**
   * 重建所有已嵌字区域的贴图（全部图片）。
   *
   * 典型场景：切换「编辑器字体」——已生成的贴图是用旧字体栅格化好的位图，只改
   * 配置不会让它们自动重画，必须显式重建。擦除底色是按几何缓存的，所以这里只
   * 会重跑排版 + 编码，不会重新做耗时的擦除。
   */
  const refreshEditorPatches = useCallback(async () => {
    for (const img of imagesRef.current) {
      for (const r of img.regions) {
        if (isAiOwned(r) || !regionNeedsComposite(r)) continue;
        await recompositeRegion(img.id, r.id);
      }
    }
  }, [recompositeRegion]);

  /**
   * Drop every in-memory editor cache. Called when the gallery is wholesale
   * replaced (work-state import): the erased-base cache is keyed by region
   * geometry only (`regionGeomKey`), so leftovers from the previous gallery
   * could otherwise be reused for restored images that happen to share a
   * region id and box.
   */
  const clearEditorCaches = useCallback(() => {
    erasedCacheRef.current.forEach(e => releaseObjectURL(e.url));
    erasedCacheRef.current.clear();
    // 落盘的擦除底图一起丢：键里带着 imageId，换一份图库后旧条目永远不会被读到，
    // 留着只是占空间（导入的图库即使 id 相同，底图也已经不是同一张）。
    void clearEraseRecords();
    debounceRef.current.forEach(t => clearTimeout(t));
    debounceRef.current.clear();
    editStampRef.current.clear();
    compositingRef.current.clear();
    compositedAtRef.current.clear();
    // 清缓存后允许重新后台取色（否则旧 key 会让这格一直保持旧色）。
    inkFetchRef.current.clear();
    aiBaseRebasedRef.current.clear();
    erasedBaseCompositedRef.current.clear();
    // 涂抹擦除的撤销栈记的是「上一版掩码」，图库整体换掉后那些 id 可能指向别的图。
    strokeStackRef.current = [];
    // 「擦除中」与未结算的擦除快照同理：换了一份图库后一律作废。
    setErasingIds(prev => (prev.size === 0 ? prev : new Set()));
    eraseSnapshotRef.current.clear();
    revertEpochRef.current.clear();
    // 整页擦除结果只属于「这一页的像素」，图库整体换掉后一律作废。
    pageErasedRef.current.clear();
    pageRunRef.current.clear();
    pageFanoutRef.current.clear();
    pageEpochRef.current.clear();
    setComputedFontSizes(prev => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  return {
    busy,
    translating,
    translatingImageIds,
    computedFontSizes,
    updateEditorRegion,
    updateEditorRegions,
    dropRegionCache,
    applyManualEraseStroke,
    undoManualEraseStroke,
    clearManualErase,
    manualUndoDepthOf,
    erasePaintPending,
    erasingIds,
    eraseStopped,
    abortErase,
    resumeErase,
    translateImageRegions,
    translateAllImages,
    translateSingleImage,
    translateSelectedRegions,
    stopTranslation,
    unfreezeTranslation,
    freezeTranslation,
    resetRegion,
    hardResetRegion,
    fillFrozenImage,
    fillFrozenAllImages,
    unfillFrozenImage,
    unfillFrozenAllImages,
    reeraseImage,
    erasePageImage,
    reeraseAllImages,
    resyncEditedRegions,
    refreshEditorPatches,
    clearEditorCaches,
    recompositeRegion,
  };
}
