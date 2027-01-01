
export interface RestoreBox {
  id: string;
  x: number;       // Percentage 0-100 relative to the region (not the full image)
  y: number;
  width: number;
  height: number;
  inverse: boolean; // true = keep AI result inside box, restore outside
}

/**
 * Detection classes returned by the comic-detector API (docs/API_RTDTR.md).
 *
 * NOTE: a `bubble` outline is an OUTER/grouping box. When it fully encloses a
 * `text_bubble` (its text), the detection pass drops it as a redundant outer
 * box (services/detectionService.ts → dropEnclosingBoxes). Only bubbles that
 * enclose nothing survive, and those stay context-only (see Region.contextOnly)
 * — a `bubble` is never an AI-redraw unit.
 */
export type DetectedClass = 'bubble' | 'text_bubble' | 'text_free';

/**
 * comic-text-detector 的像素级文字掩码（「高级参数调整 → 文字掩码精准擦除」
 * 开启时由 /detect 挂到文本框上）。
 */
export interface RegionTextMask {
  /** base64 PNG（0/255 灰度，255=文字像素），裁剪到检测框外扩几像素的范围。 */
  png: string;
  /** 掩码 PNG 在整页中的位置（整页宽高的百分比，与 Region.x/y 同一坐标系）。
   *  检测上传的图可能被缩放过，所以用百分比而不是像素，擦除时按目标图尺寸
   *  还原即可对齐。 */
  rect: { x: number; y: number; w: number; h: number };
}

/**
 * 自动检测气泡在**一页**上最后一次的结果（见 UploadedImage.detectionStatus）。
 *
 * 'done' = 这次请求跑成功了 —— 哪怕一个框都没检出（封面、插图、无字跨页）。
 * 'failed' = 请求失败（后端不在线 / 超时 / 5xx），这页还没拿到结果。
 * undefined = 还没跑过检测。
 *
 * 为什么要记：检测结果本身（region 框）只在检出东西时才留下痕迹，所以「跑过但没结果」
 * 和「从没跑过」在数据上完全一样。没有这个标记，零框页面会被每一次整批检测反复重跑；
 * 有了它，跨重启也能看出「这页上次没跑成」，下次整批会把它挑回来补跑。
 */
export type DetectionStatus = 'done' | 'failed';

/**
 * 检测置信度的**下限**（0-100，与 AppConfig.detectionConfidenceThreshold 同单位）。
 *
 * 它同时是两件事的下限：
 *  - /detect 请求下发给后端的 conf_threshold —— 检测永远按这个下限取框，把「低分
 *    框」也一并取回来，交由前端按用户阈值实时取舍（见 isRegionAboveThreshold）；
 *  - 「置信度过滤」滑块的物理下限 —— 数据里没有比它更低的框，滑不到那儿。
 */
export const DETECTION_CONFIDENCE_FLOOR = 30;

/**
 * 某张图当前生效的置信度阈值（0-1）。
 *
 * 图片级覆盖（UploadedImage.detectionConfidenceThreshold）优先，未设置时跟随全局
 * `AppConfig.detectionConfidenceThreshold`。分属两套单位：配置是 0-100，这里是 0-1。
 */
export const effectiveDetectionThreshold = (
  image: Pick<UploadedImage, 'detectionConfidenceThreshold'>,
  globalThresholdPercent: number
): number => (image.detectionConfidenceThreshold ?? globalThresholdPercent) / 100;

/**
 * 这一框是否达到置信度阈值。
 *
 * 没有 confidence 的框（手画框、老会话遗留框）一律放行 —— 过滤只针对「自动检测
 * 产生的、带分数的框」。达到阈值才显示 / 参与处理 / 进导出。
 */
export const isRegionAboveThreshold = (
  r: Pick<Region, 'confidence'>,
  threshold: number
): boolean => r.confidence === undefined || r.confidence >= threshold;

/**
 * Decides whether a region enters the AI redraw pipeline (masked + painted)
 * and is shown as a working box in the AI-generation canvas. Editor-mode
 * visibility is NOT governed by this — the editor always works on text
 * regions (see contextOnly).
 *
 * Only text regions (text_bubble + text_free) and manual regions paint.
 * `bubble` outlines are context-only markers, never painted — and a bubble
 * that encloses text was already dropped by detection before it could become a
 * region (services/detectionService.ts → dropEnclosingBoxes).
 *
 * `threshold`（0-1，可选）= 当前生效的置信度阈值（见 effectiveDetectionThreshold）。
 * 传来的框低于它就算「无效」：不渲染、不参与翻译/重绘/擦除、不进导出。不传 = 不过滤
 * （老调用点保持原语义）。
 */
export const isRegionPaintable = (
  r: Pick<Region, 'source' | 'detectedClass' | 'contextOnly' | 'confidence'>,
  threshold?: number
): boolean => {
  if (threshold !== undefined && !isRegionAboveThreshold(r, threshold)) return false;
  if (r.source === 'auto' && r.detectedClass) {
    return r.detectedClass === 'text_bubble' || r.detectedClass === 'text_free';
  }
  // Manual / legacy regions keep the historical contextOnly semantics.
  return !r.contextOnly;
};

/**
 * 「这一页还要不要跑自动检测」—— 自动检测据此跳过已经处理过的页面，整批重跑不再
 * 把整个图库重新过一遍检测接口（见 hooks/useImageProcessor.ts → handleAutoDetect）。
 *
 * 判定顺序（先命中先返回）：
 * 1. 已经有文字区（text_bubble / text_free）→ 跳过：这些框就是上一次检测的产物，
 *    重跑只会得到同一批框，而且会整批撞在 regionOverlapsExisting 的去重上，白等
 *    一轮网络往返。
 * 2. 只剩下人工标注（手画框、以及没有 detectedClass 的历史遗留框 —— 统一按
 *    `source !== 'auto'` 判）→ **完全由 `skipManualOnlyPages` 说了算**，记忆不参与：
 *    开着 = 用户手框过就是处理过了，跳过；关着 = 这类页面一直参与检测（开关的语义
 *    就是「反复检测这类页也没关系」）。
 * 3. 一个框都没有 → 只看记忆：`detectionStatus === 'done'`（跑过一次，哪怕一个框都
 *    没检出）→ 跳过。没有这条，封面 / 插图 / 无字页会被每一轮整批检测反复重跑。
 * 4. 其余（从没跑过、或上次跑失败 'failed'）→ 检测 —— 失败页跨重启也会被挑回来补跑。
 *
 * 标记由检测流程写回（成功 = 'done'，请求失败 = 'failed'），随会话 / 工作状态包持久化。
 *
 * 因此升级后第一次整批检测会把所有「没有记忆」的页面（包括老项目里那些以前检出 0 个
 * 框的页面）重跑一遍并记下结果，之后不再重复 —— 老项目不需要额外的开关来补跑。
 *
 * 用户想强制重跑某一页时用「当前图片」范围：那条路径不受这里的任何一条影响。
 */
export const shouldSkipBubbleDetection = (
  page: Pick<UploadedImage, 'regions' | 'detectionStatus'>,
  skipManualOnlyPages: boolean
): boolean => {
  if (page.regions.some((r) => r.detectedClass === 'text_bubble' || r.detectedClass === 'text_free')) {
    return true;
  }
  if (page.regions.some((r) => r.source !== 'auto')) return skipManualOnlyPages;
  return page.detectionStatus === 'done';
};

/**
 * Per-region text style used by the in-place manga text editor.
 * color/outline are written by the AI colour module (translation) and the
 * dock 字色 toggle; fontFamily is the dock 字体 override (see
 * services/fontService.ts); rotation is the dock 旋转 control (degrees, CW).
 */
export interface EditorTextStyle {
  fontSize?: number;      // px; undefined = auto-fit to the region box
  isVertical?: boolean;   // undefined = auto heuristic (tall box / global default)
  color?: string;         // set by the AI colour module / dock 字色 toggle / 吸管; default '#000000'
  /** 字色从哪来：'manual' = 用户手动钉住（dock 黑字/白字、原图吸管），
   *  'auto' = 机器选的（AI 颜色模块，或擦除时量到的原文墨色）。只在
   *  editorAutoTextColor 打开时，合成器才会用实测墨色覆盖非 manual 的值，
   *  所以手动选过的颜色永远不会被悄悄换掉。 */
  colorSource?: 'manual' | 'auto';
  /** 描边色。不显式指定时按字色推：白字黑边，其余（黑字/彩字/灰字）白边。 */
  outlineColor?: string;
  outlineWidth?: number;  // default: auto (fontSize×0.12)，黑字也带白边；显式 0 = 关掉描边
  isBold?: boolean;       // reserved, default true
  fontFamily?: string;    // this region's font stack; undefined = AppConfig.editorFontFamily (global default)
  /** 整块文字的旋转角度（度，顺时针为正）。0/undefined = 不旋转。
   *  非 0 时文字块以框中心为轴旋转，并改为在框内双向居中（横排平时是靠左的），
   *  这样旋转后溢出是对称的，合成器的对称留白（见 compositeRegionPatch）才成立。 */
  rotation?: number;
}

/**
 * 这一格 AI 重绘的意图（提示词模块的 tab）。它决定：
 *  - 选区提示词用哪个槽（见 Region.customPrompt / customPromptErase / customPromptFree）；
 *  - 译文是否作为上下文拼进重绘 payload（只有 'translate' 拼）；
 *  - AI 结果在编辑器里怎么显示（翻译→已冻结 / 擦除→已擦除 / 自定义→AI 独占只读）。
 * `undefined` = 用户还没表态，运行时沿用提示词模块记忆的 tab。
 */
export type RedrawIntent = 'translate' | 'erase' | 'custom';

/**
 * 当前开关下可用的重绘场景。翻译 / 擦除本质上属于漫画汉化功能（气泡译文、
 * 擦字重绘），所以漫画模块关闭后只剩「自定义」—— UI 用它来决定显示哪几个
 * 场景按钮，管线的实际判定也走同一个来源，两边不会各说各话。
 */
export const availableRedrawIntents = (enableMangaMode: boolean): readonly RedrawIntent[] =>
    enableMangaMode ? ['translate', 'erase', 'custom'] : ['custom'];

/**
 * 把一个场景规整到当前开关可用的范围：漫画模块关闭 → 一律「自定义」，
 * 哪怕 config / region 里存着历史遗留的 'translate' / 'erase'。
 */
export const clampRedrawIntent = (
    intent: RedrawIntent | undefined,
    enableMangaMode: boolean,
    fallback: RedrawIntent = 'translate'
): RedrawIntent => (!enableMangaMode ? 'custom' : intent ?? fallback);

/**
 * 有效重绘意图：本框自己的覆盖 ?? 兜底（一般是全局「默认场景」）。
 *
 * 关键点：**已完成的框不再跟随兜底**。
 * 绝大多数框的标记都是「跟随默认」（redrawIntent 为 undefined），如果它们完成
 * 之后还继续读"当前默认场景"，那么用户改一次默认场景，所有已画好的成品的语义
 * （编辑器显示态、用哪套提示词槽、要不要译文…）都会跟着变 —— 这是错的：完成时
 * 跑的是哪个场景，这个框就永远是哪个场景。
 *
 * 管线在产出结果时会把当时的场景**落库**（见 useImageProcessor 的
 * `redrawIntent: <跑了哪个场景>`），所以正常路径下这里直接读到覆盖值。
 * 老会话的已完成框没有落库值，就从产物形态反推：
 *  - aiErasedBase（AI「擦除」产出的干净底图）→ 一定是 'erase'；
 *  - editorFrozenText（AI「翻译」hold back 的译文）→ 一定是 'translate'。
 */
export const effectiveIntentOf = (
    v: {
        redrawIntent?: RedrawIntent;
        status?: Region['status'];
        aiErasedBase?: boolean;
        editorFrozenText?: string;
    },
    fallback: RedrawIntent = 'translate',
    /** 漫画模块关闭 → 只剩「自定义」：翻译 / 擦除这些漫画场景一律规整回去。 */
    enableMangaMode: boolean = true
): RedrawIntent => {
    if (!enableMangaMode) return 'custom';
    if (v.redrawIntent) return v.redrawIntent;
    if (v.status === 'completed') {
        if (v.aiErasedBase) return 'erase';
        if (v.editorFrozenText?.trim()) return 'translate';
    }
    return fallback ?? 'translate';
};

/**
 * 「AI 判定这一格没有文字」的占位标记 —— 往 editorText 里写一个空格。
 *
 * 整页翻译时模型会对误检出来的空框回 `source:"" / zh:""`，这是一个**合法的
 * 终结答案**，但译文为空 = 没有任何字段能表明「这一格已经处理过」，于是翻译
 * 按钮永远可按、每次都会把整页重新发一遍。写入一个空格就把这个状态落了库。
 *
 * 空格是刻意选的：它不会被排版（textLayout 对纯空白返回 null）、不会产生贴图
 * （regionNeedsComposite 同样 trim 后判断）、也不会被当成「已嵌字」而改变状态；
 * 只有「这一格是否已处理」的判断认它（见 isTranslationHandled）。
 * 用户想强制重翻，把框里的文字清空即可（用户清空写入的是 ''，算未处理）。
 */
export const EMPTY_TEXT_MARK = ' ';

/**
 * 这一格是否已经「处理过」—— 翻译目标选择据此过滤，已处理的框不再重复请求。
 *
 * 这里必须用**存在性**而不是 trim 后的内容：空框的标记就是一个空格，trim 之后
 * 是空串，用 trim 判断永远认不出来（翻译按钮会一直可按）。用户手动清空输入框
 * 写入的是 ''（假值）→ 仍算未处理，可以重新翻译。
 */
export const isTranslationHandled = (
  r: Pick<Region, 'editorText' | 'editorFrozenText' | 'customTranslation'>
): boolean =>
  !!r.editorText || !!r.editorFrozenText?.trim() || !!r.customTranslation?.trim();

export interface Region {
  id: string;
  x: number; // Percentage 0-100 relative to image
  y: number; // Percentage 0-100 relative to image
  width: number; // Percentage 0-100
  height: number; // Percentage 0-100
  type: 'rect'; // Extensible for future shapes
  status: 'pending' | 'processing' | 'completed' | 'failed';
  processedImageUrl?: string; // Object URL of the API-generated patch
  /** The region dimensions at the time processedImageUrl was generated (percentages). Used for display/stitch alignment when the green frame is resized. */
  anchorX?: number;
  anchorY?: number;
  anchorWidth?: number;
  anchorHeight?: number;
  source?: 'manual' | 'auto'; // To distinguish manually drawn vs AI detected regions
  /** Class reported by the detection API. 'bubble' boxes are kept as
   *  context-only markers (reserved for later use); text_bubble / text_free
   *  are the editable text areas in editor mode. */
  detectedClass?: DetectedClass;
  /** 自动检测的置信度（0-1，见 DetectedClass）。手画框没有这个字段。
   *  「置信度过滤」（见 isRegionAboveThreshold）据此决定这一框是否显示 /
   *  参与翻译重绘 / 进导出 —— 低于当前有效阈值时该框视为无效（数据仍保留，
   *  阈值调低即复活）。 */
  confidence?: number;
  /** comic-text-detector 像素掩码（见 RegionTextMask）。仅当「文字掩码精准
   *  擦除」或「自动取色」开启、且检测时后端掩码模型就绪才会存在；擦除时与
   *  洞检测取并集。 */
  textMask?: RegionTextMask;
  /** /detect 阶段用整页 CTD 掩码从原图量出的原文墨色 '#rrggbb'。检测时整页
   *  模型已经跑过，顺手算好，嵌字直接沿用 —— 不必为了取色单独打一次 /erase。
   *  没有（旧会话 / 模型未就绪 / 量不准）时回落到擦除阶段的取色结果。 */
  inkColor?: string;
  /** 「翻译」tab 的选区提示词（历史上也承载过译文缓存块，已迁出到
   *  customTranslation）。仅当 redrawIntent='translate' 时作为该框的提示词生效。 */
  customPrompt?: string; // Image-specific prompt overrides global prompt
  /** 「擦除」tab 的选区提示词。与 customPrompt 并存、互不覆盖；永不携带译文块。 */
  customPromptErase?: string;
  /** 「自定义」tab 的选区提示词（无默认值）。 */
  customPromptFree?: string;
  /** 这一格的 AI 重绘意图。undefined = 未表态，运行时沿用记忆的 tab。 */
  redrawIntent?: RedrawIntent;
  /** 译文（独立字段，不再塞进提示词里的 marker 块）。翻译阶段写入；
   *  仅当 redrawIntent='translate' 时作为上下文拼进重绘 payload。 */
  customTranslation?: string;
  /** 整页 AI 翻译一并识别出的原文（保留原语言）。仅供展示参考 / 复制，
   *  永不参与排版，也不进重绘 payload。 */
  sourceText?: string;
  /** Visible context only — not translated or painted. Set for `bubble`
   *  outlines: a bubble is the redundant OUTER box around a `text_bubble` and
   *  is dropped by detection whenever it encloses text (see DetectedClass), so
   *  only empty bubbles reach here. */
  contextOnly?: boolean;
  restoreBoxes?: RestoreBox[]; // Box-based restore regions (框选还原)
  restoreMaskUrl?: string; // Brush-based restore mask Object URL (涂抹还原), alpha=1=processed, 0=original

  // --- In-place manga text editor (editor workflow mode) ---
  editorText?: string;        // Edited/typeset text
  editorErased?: boolean;     // Original text inside the region has been flood-fill erased
  editorStyle?: EditorTextStyle; // Typeset style overrides
  /** 手动涂抹的擦除掩码（「涂抹擦除」模式在主画布上涂出来的）。页锚定：rect 是
   *  整页百分比，与 textMask 同一套对齐逻辑 —— 框被拖动后掩码仍对齐原像素。 */
  manualEraseMask?: RegionTextMask;
  /** 手动掩码的版本号：每涂一笔 +1，撤销回退。进擦除缓存键（见 compositeRegionPatch），
   *  改了掩码就必须重擦，否则同几何会命中旧结果。 */
  manualEraseRev?: number;
  editorComposited?: boolean; // processedImageUrl was produced by the editor compositor
  /** AI translation held back from the image (翻译冻结): the editor keeps the
   *  translated text here without typesetting it — used for sfx / stylized
   *  lettering / text_free on complex backgrounds that are left for AI redraw.
   *  Field present (non-empty) = region is frozen; unfreezing moves it into
   *  editorText and typesets it. */
  editorFrozenText?: string;
  /** 整格铺色（合成器在擦除之上、文字之下铺一层纯色）。冻结框批量处理的产物：
   *  冻结框原文擦不干净时，用户选「实测底色平铺 / 全涂白 / 全涂黑」把译文直接
   *  排在一块干净底色上 —— 不再等 AI 重绘。可以反复换色，「改回冻结」则整个
   *  退回冻结态。只有这个功能会设它，所以「铺过色 + 有文字」就是它的全部产物。 */
  editorWhitedOut?: boolean;
  /** 铺色来源：'white' / 'black' / 'measured'（后端 dry-run 量到的实测底色）。
   *  undefined = 白（历史行为）。只在 editorWhitedOut 为 true 时生效。 */
  editorWhiteoutFill?: 'white' | 'black' | 'measured';
  /** 'measured' 时实际铺的颜色（'#rrggbb'，来自 dry-run 的 bg_color）。量不到
   *  时合成器回落纯白。 */
  editorWhiteoutColor?: string;
  /** 翻译落库时后端 dry-run 给出的「本地擦除能不能擦干净」判据（见
   *  services/mangaEditor.ts → assessRegionErase）。'complex' = 预计擦不干净 →
   *  这一格冻结。判不出来（后端不在线）时没有这个字段。 */
  eraseVerdict?: 'flat' | 'complex';
  /** dry-run 顺手量到的底色（'#rrggbb'）—— 冻结框批量「实测底色平铺」直接用它，
   *  不必为了一个颜色再跑一次擦除。 */
  eraseBgColor?: string;
  /** LEGACY: set when a completed AI-redrawn bubble fully contains this text
   *  region (the bubble's patch already wiped the original text, so the
   *  region's base is clean). Bubble-outline redraw has been removed, so no
   *  new region gets this flag — kept only so old persisted sessions still
   *  composite correctly. Effects:
   *  - editor composites text ON TOP of the AI bubble patch (not the
   *    original crop) and skips erasure;
   *  - batch erase skips it; batch translation still runs but holds the
   *    result frozen (editorFrozenText) until the user reveals it. */
  aiBubbleBase?: boolean;
  /** Set when an AI-redraw completed this box under the 「擦除」intent: the box's
   *  own patch is already a text-free base. Effects:
   *  - the editor composites text ON TOP of this AI patch and never erases
   *    (the base is clean) — any editor erasure this box already had is
   *    INVALIDATED when the AI result lands (see useMangaEditor's cleanup
   *    effect): AI 产物绝对优先，编辑器的擦除结果一律让位；
   *  - the box stays editable (NOT AI-owned) so the user can typeset into it. */
  aiErasedBase?: boolean;
  /** AI「擦除」产物本体（干净底图，Object URL，独立所有）。
   *  必须和 processedImageUrl 分开存：合成器一旦跑过，processedImageUrl 就是
   *  「底图 + 文字」的成品，再拿它当底图会把上一版文字烤进去（改字/拖框重影）；
   *  而"没有东西可渲染"时 processedImageUrl 会被连带清掉，底图也会一起消失
   *  （于是退回原图、原文又露出来）。编辑器每次都从这一份底图重建贴图。 */
  aiEraseBaseUrl?: string;
  /** Editor patch overflow margin beyond the anchor box, as % of the full image
   *  width/height (patch extends this far past the crop on each side so
   *  overflowing text stays visible). 0/undefined = crop-sized patch. */
  patchMarginX?: number;
  patchMarginY?: number;

  // Retry diagnostics. retryCount counts failed attempts in the current run
  // (cleared when the user manually triggers a fresh processing pass on this
  // region). errorHistory keeps short error messages for the same attempts —
  // surfaced in UI only when AppConfig.showRetryDiagnostics is on.
  retryCount?: number;
  errorHistory?: string[];
}

export interface ImageHistoryState {
  previewUrl: string;
  regions: Region[];
  finalResultUrl?: string;
  width: number;
  height: number;
  fullAiResultUrl?: string; // Added to history
  /** True when this snapshot is a committed 应用为原图 result (see UploadedImage). */
  appliedAsOriginal?: boolean;
}

export interface UploadedImage {
  id: string;
  file: File;
  previewUrl: string;       // Display URL (may be compressed in balanced mode)
  originalUrl: string;      // Untouched source file, full resolution (never compressed). API crops must go through baseImageUrl(), not this directly.
  /**
   * Set once 应用为原图 commits the current result: previewUrl now IS the picture
   * the canvas shows, while originalUrl still holds the pre-apply source file
   * (kept at full resolution for API crops). Export resolvers must therefore
   * read previewUrl instead of falling back to originalUrl. Cleared by
   * undo/redo when the state is rolled back before the apply.
   */
  appliedAsOriginal?: boolean;
  thumbnailUrl: string;     // Small thumbnail for gallery
  originalWidth: number;
  originalHeight: number;
  regions: Region[];
  finalResultUrl?: string; // The stitched final image
  fullAiResultUrl?: string; // The raw full-size output from the AI (before any cropping)
  isSkipped?: boolean; // If true, excluded from batch processing (still exportable, as its result view)
  customPrompt?: string; // Full image specific prompt
  /** 自动检测气泡的「记忆」：这页最后一次检测的结果，随会话 / 工作状态包持久化。
   *  跳过判定用它（见 shouldSkipBubbleDetection），所以整批检测不会反复重跑已经跑过
   *  的页面 —— 哪怕是「一个框都没检出」的空结果页。'应用为原图' 会把内容换掉，那时
   *  标记随之清空（旧记忆描述的是旧画面）。 */
  detectionStatus?: DetectionStatus;
  /** 图片级「置信度过滤」阈值（0-100，同 AppConfig.detectionConfidenceThreshold）。
   *  undefined = 跟随全局设置；设置后这张图用独立阈值，可再清空回跟随
   *  （见 effectiveDetectionThreshold / isRegionAboveThreshold）。 */
  detectionConfidenceThreshold?: number;
  /** 全图遮罩模式下的「图片级意图 / 三套 tab 提示词 / 图片级译文」。语义同 Region。 */
  redrawIntent?: RedrawIntent;
  customPromptErase?: string;
  customPromptFree?: string;
  customTranslation?: string;
  
  // History for Undo/Redo of "Apply as Original"
  history: ImageHistoryState[];
  historyIndex: number;
}

/**
 * The picture the canvas currently shows as its base — the correct source for
 * AI crops, masks and payloads.
 *
 * Normally that is the untouched full-resolution original (the preview may be a
 * downscaled copy in balanced mode). After 应用为原图 the preview IS the
 * committed picture while originalUrl still holds the pre-apply file, so
 * reading the original would send the AI the OLD image and misalign every
 * region box (which the user drew on the new one).
 */
export const baseImageUrl = (
  img: Pick<UploadedImage, 'appliedAsOriginal' | 'originalUrl' | 'previewUrl'>
): string => (img.appliedAsOriginal ? img.previewUrl : (img.originalUrl || img.previewUrl));

export type AiProvider = 'openai' | 'gemini';

/**
 * OpenAI 兼容链路上用哪种图片接口（连接设置里可切）：
 * - 'chat'：POST /v1/chat/completions，把切片塞进 messages 的多模态对话式生图
 *           （历史默认，兼容面最广）；
 * - 'edit'：POST /v1/images/edits，图像专用「图生图」接口
 *           （multipart/form-data 上传原图 + prompt）。
 *
 * 没有接 /v1/images/generations：那是纯文生图，不接受输入原图，接进来只会
 * 丢掉我们裁好的切片，与图生图管线天然不兼容。
 */
export type OpenAIImageEndpointMode = 'chat' | 'edit';

export type ThemeType = 'light' | 'dark' | 'ocean' | 'rose' | 'forest';

export type Language = 'zh' | 'en';

export type ProcessingMode = 'api' | 'manual' | 'editor';

/**
 * 画布标签页。
 *
 * 分成两类：
 *  - **查看页**：`original` 准备 = 只看原图；`result` 已完成 = 只看结果图。
 *    两处都不画框（准备页以前也画框、也能框选，现在统一收到工作页里）。
 *  - **工作页**：`edit` 编辑（编辑器）/ `redraw` 重绘（AI 重绘）/ `patch` 修补
 *    （手动修补工坊）。三者等价：框可见可交互（选中/移动/缩放/画新框）+ 框内
 *    贴图实时预览，所以能一边改一边看结果。
 */
export type ViewMode = 'original' | 'result' | 'edit' | 'redraw' | 'patch';

/** 工作页 = 画框 + 贴图预览（编辑 / 重绘 / 修补）。 */
export const isWorkView = (v: ViewMode): boolean => v === 'edit' || v === 'redraw' || v === 'patch';

/** 每个工作流对应的工作页 —— 切换工作流 / 首次进入时自动落到它。 */
export const workViewOf = (mode: ProcessingMode): ViewMode =>
    mode === 'editor' ? 'edit' : mode === 'manual' ? 'patch' : 'redraw';

export type PerformanceMode = 'unlimited' | 'balanced';

/**
 * A saved API endpoint preset: base URL + API key + model, name-labelled.
 * Several of them are kept side by side (one per relay / vendor / account) so
 * the user can switch endpoints in one click instead of retyping the triple.
 * Persisted inside AppConfig (→ localStorage), one list per API family.
 */
export interface ApiProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 这个生图 API 是否支持「擦除」场景。
   *  `undefined` = 未表态 → 视为支持（新建 / 存量配置默认勾选，用户须主动取消）。
   *  「自定义」场景恒可用（见 profileSupportsIntent），所以不需要标记。 */
  supportsErase?: boolean;
  /** 这个生图 API 是否支持「翻译」场景。`undefined` = 视为支持。
   *  未勾选时翻译阶段与「翻译」场景的重绘都不跑（省额度 / 省时间）。 */
  supportsTranslate?: boolean;
}

/**
 * 某一个生图配置组是否支持某个重绘场景。
 *
 * 「自定义」是所有 API 固定可用的场景，永远返回 true；其余场景看配置组上的
 * 勾选标记。未表态（undefined）与未选择配置组都按「支持」处理 —— 这样存量
 * 配置、旧导出文件、自定义 URL/Key 的行为与以前完全一致，不会突然什么都不跑。
 */
export const profileSupportsIntent = (
  profile: ApiProfile | null | undefined,
  intent: RedrawIntent
): boolean => {
  if (intent === 'custom') return true;
  if (!profile) return true; // 未使用配置组（自定义 URL/Key）→ 不设限
  return intent === 'erase' ? profile.supportsErase !== false : profile.supportsTranslate !== false;
};

/** 当前生效的生图配置组（null = 未选配置组，走自定义 URL/Key）。 */
export const activeImageApiProfile = (config: AppConfig): ApiProfile | null =>
  (config.imageApiProfiles ?? []).find(p => p.id === config.activeImageApiProfileId) ?? null;

/**
 * 当前生图 API 是否支持某个重绘场景 —— 管线与 UI 共用这一个判定，两边不会
 * 各说各话（场景按钮的禁用态、翻译按钮的禁用态、实际跑哪些框都读它）。
 */
export const imageApiSupportsIntent = (config: AppConfig, intent: RedrawIntent): boolean =>
  profileSupportsIntent(activeImageApiProfile(config), intent);

/**
 * 思考强度（翻译调用）：透传给 OpenAI 兼容接口的 `reasoning_effort`。
 *
 *  - 'none'   不思考（最低档，翻译这种轻任务默认就用它：更快、更省 token）
 *  - 'low'    'medium'  'high'  逐级加大模型思考预算
 *
 * 只会加到**翻译端点**的请求体（/chat/completions）上：编辑器整页翻译、
 * 单框翻译、术语表 AI 选择。AI 重绘走图片端点，不受它影响。
 */
export type TranslationReasoningEffort = 'none' | 'low' | 'medium' | 'high';

/** 翻译请求体里要并入的 `{ reasoning_effort }` 片段；未配置时不发该字段。 */
export const translationReasoningParams = (
  effort: TranslationReasoningEffort | undefined,
): { reasoning_effort?: TranslationReasoningEffort } =>
  effort ? { reasoning_effort: effort } : {};

/** 档位顺序（低 → 高），两处设置面板共用，避免选项漂移。 */
export const TRANSLATION_REASONING_EFFORTS: readonly TranslationReasoningEffort[] =
  ['none', 'low', 'medium', 'high'];

/** 档位 → i18n 文案 key（zh / en 均已提供）。 */
export const TRANSLATION_REASONING_LABEL_KEYS: Record<
  TranslationReasoningEffort,
  'reasoningNone' | 'reasoningLow' | 'reasoningMedium' | 'reasoningHigh'
> = {
  none: 'reasoningNone',
  low: 'reasoningLow',
  medium: 'reasoningMedium',
  high: 'reasoningHigh',
};

/**
 * 「FLUX 画布」可选档位（AppConfig.fluxCanvas），单位 px。
 *
 * 模型固定在正方形画布上跑，输入先缩到画布内（只缩不放）再反射补边 —— 画布越大
 * 降采样越少、越清晰，耗时与显存按面积涨。256 比默认档快但更糊；1024 以上才是
 * 真正少降采样。后端还会按 16 的倍数取整并夹在 256~2048 之间。
 */
export const FLUX_CANVAS_TIERS = [256, 384, 512, 768, 1024, 1536, 2048] as const;

export interface AppConfig {
  prompt: string;
  /** 默认重绘场景：所有**没有单独改过**的切片（region / 全图模式下的图片）
   *  都走它；单独改过的切片走自己的 redrawIntent。见 RedrawIntent。 */
  defaultRedrawIntent: RedrawIntent;
  // Execution Mode is now effectively handled by concurrencyLimit
  // 1 = Serial, >1 = Concurrent
  executionMode: 'concurrent' | 'serial'; 
  concurrencyLimit: number;
  
  // Advanced: If an image has no regions, process the whole image
  processFullImageIfNoRegions: boolean;
  
  // Retry & Timeout Settings
  apiTimeout: number; // in milliseconds
  maxRetriesPerRegion: number; // per-region retry budget (excludes first attempt). Standard mode: each region counts independently. Full-image-masking mode: all regions in an image share one counter (one API call per image).
  /** 整批「跑完再重试」轮数（0 = 关闭）：一次翻译/重绘 sweep 结束后扫描图库，
   *  只要还有未处理（pending）或处理失败（failed）的框，就整体再跑一轮，最多
   *  这么多轮。与 maxRetriesPerRegion（单轮内同一框的尝试次数）相互独立。 */
  maxRetryRounds: number;
  showRetryDiagnostics: boolean; // show per-region retry count badge + error history

  // Workflow Mode
  processingMode: ProcessingMode;

  // Performance Mode
  performanceMode: PerformanceMode;

  /** Persist the editing session to IndexedDB so it survives reloads/tab
   *  discards. When false, nothing is written to disk (and any previously
   *  persisted session is wiped) — the user should exempt the site from the
   *  browser's tab sleeping to avoid losing work. */
  enableSessionPersistence: boolean;
  
  // Theme & Language
  theme: ThemeType;
  language: Language;

  // Provider Settings
  provider: AiProvider;
  
  // OpenAI Specifics
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  /** OpenAI 兼容链路用哪种图片接口（见 OpenAIImageEndpointMode）。默认 'chat'。 */
  openaiImageEndpointMode: OpenAIImageEndpointMode;

  /**
   * AI 重绘请求的**附加参数**：一段 JSON 对象文本（可留空）。
   *
   * 绝大多数接口不需要它，所以留空 = 请求体与以前完全一致（一个字节都不多
   * 发）。填了就原样并进重绘请求的负载：
   *  - OpenAI 兼容链路：chat 并入 JSON body，edits 并入 multipart 表单字段；
   *  - Gemini 原生：并入 generateContent 的 config。
   *
   * 典型用途是中转站 / 自部署后端的私有开关，例如
   * `{"size": "512x512", "num_inference_steps": 8}`。
   * 解析不出对象（空串 / 语法错 / 数组）时**静默忽略**，不让手滑的 JSON
   * 变成一次重绘失败；同名键会覆盖内置字段（model / prompt 等）。
   */
  imageApiExtraParams: string;

  // Saved image-generation endpoints (OpenAI-compatible). Switching a preset
  // writes its url/key/model into the openai* fields above.
  imageApiProfiles: ApiProfile[];
  /** id of the preset the openai* fields currently mirror (null = custom values). */
  activeImageApiProfileId: string | null;

  enableSquareFill: boolean; // New: Pad image to 1:1 square (blurred background) before sending
  squareFillSize: number; // px: square edge length for square fill (content is never downscaled below its original size)
  squareFillCropInset: number; // px: extra pixels trimmed from every side when cropping back (0 = exact original-ratio box)
  
  // Gemini Specifics
  geminiApiKey: string;
  geminiModel: string;

  // Backend Detection Settings (Python)
  pythonBackendUrl: string; // Unified Python backend base URL, e.g. http://localhost:5001 (hosts /detect, /erase, /health)
  
  // Detection Tuning
  detectionInflationPercent: number; // e.g. 10 for 10% expansion
  detectionOffsetXPercent: number; // e.g. 0
  detectionOffsetYPercent: number; // e.g. 0
  /** 置信度过滤阈值（0-100，e.g. 30 = 0.3）：低于它的自动检测框不显示 / 不参与
   *  翻译重绘 / 不进导出。这是「全部图片」的默认值；某张图可用
   *  UploadedImage.detectionConfidenceThreshold 单独覆盖。下限 = DETECTION_CONFIDENCE_FLOOR。 */
  detectionConfidenceThreshold: number; // e.g. 30 for 0.3
  /** 自动检测气泡的跳过策略：开着 = 「只剩手画框、还没有任何文字区」的页面也跳过
   *  （用户手框过就当他处理过这页了），关着 = 这类页面照旧检测。已经有文字区的页面
   *  无论开关如何都会被跳过。判定见 types.ts → shouldSkipBubbleDetection。 */
  detectionSkipManualOnlyPages: boolean;
  /** 文字掩码精准擦除：开启后擦除会把 /detect 挂的像素级掩码与洞检测取并集
   *  （彩色字/小注音这些难例擦得更干净）。关着时**擦除绝不用掩码** —— 即使框
   *  上存着掩码、即使「自动取色」开着，那份掩码也只会作为「取色专用」发给
   *  后端。代价：首次使用后端要下载 ~90MB 模型，检测耗时也增加
   *  （CPU 约多 2~3 秒/页）。 */
  detectionTextMask: boolean;
  /** 「翻译前自动补检测」：打开后，编辑器模式右侧面板的页级翻译按钮（当前图片 /
   *  所有图片）会先给范围内「还没检测过气泡」的页面跑一次检测，再翻译；关闭时维持
   *  原行为 —— 必须先手动点「自动检测气泡」。
   *
   *  判定与自动检测气泡的整批跳过策略同源（见 shouldSkipBubbleDetection）：已经有
   *  文字区的页、跑过一次（哪怕 0 框）的页不再检测；上次失败的页会补跑。范围只跟
   *  随翻译按钮的「作用范围」：当前图片 = 只补当前页，所有图片 = 补所有未跳过的页。
   *  单框 / 多选翻译不触发检测（它们只翻选中的框）。
   *
   *  这个开关存在的理由：检测不完美（会漏会多），认真做的时候应该先一次性检测完、
   *  人工筛框改框之后再翻译；只是想快速看内容时才要一条龙。 */
  translateAutoDetectBubbles: boolean;
  
  // Manga Module Settings (New Structure)
  enableMangaMode: boolean;        // Master switch
  enableBubbleDetection: boolean;  // Sub switch: Auto-detect regions
  enableManualEditor: boolean;     // Sub switch: Brush/Text editor
  enableVerticalTextDefault: boolean; // Sub switch: Default text orientation
  /** 嵌字默认字体：services/fontService.ts 里的字体 id，'' = 系统默认。
   *  字体文件由 Python 后端首次请求时下载并缓存（server/fonts/），前端按需取用。 */
  editorFontFamily: string;

  /** 自动取色（嵌字）：**只在 Python 后端在线时生效**。检测接口 /detect 用
   *  comic-text-detector 掩码圈出笔画，从原图量出墨色随检测结果一起返回
   *  （Region.inkColor），嵌字直接沿用，不再依赖视觉模型猜「黑/白」；旧会话
   *  没有这个字段时才回落到 /erase 响应头。后端不在线 / 颜色量不准时一律
   *  不覆盖字色（绝不使用浏览器本地擦除算法的统计值）。手动选过的字色
   *  （dock 黑字/白字、吸管）不受影响 —— 见 EditorTextStyle.colorSource。 */
  editorAutoTextColor: boolean;

  /** 只擦除气泡内的文字 —— 默认关（= 与以前完全一致，选中的框都擦）。
   *
   *  打开后，编辑器的**批量擦除**和**重新擦除**只作用于检测为气泡内文字的框
   *  （detectedClass === 'text_bubble'）：本地泛洪擦除在气泡里效果很好，但压在
   *  复杂背景上的自由文字 / 拟声词往往擦成一团糊 —— 那些框更适合留给 AI 重绘
   *  （擦除场景）或冻结，而不是在编辑器里硬擦。
   *
   *  作用范围刻意只到**批量**动作：
   *   - 单框面板上的「擦除原文」永远听用户的（立刻能看到结果，撤回也只要一次点击）；
   *   - 翻译写回时的自动擦除**不受影响** —— 译文字要排上去，不擦会与原文重叠。
   *
   *  判定只看检测类别，不做几何推断（手画框没有 detectedClass，按「气泡外」处理）。 */
  eraseOnlyInsideBubble: boolean;

  /** 擦除引擎：'local'（默认）= 后端 flood fill 洞检测 + OpenCV inpaint，5–30ms；
   *  'flux' = FLUX.2 klein 4B（4 步，实测 5.5s/框、峰值 3.24 GiB 显存）；
   *  'lama' = big-lama（TorchScript，CPU 可跑，无需显卡，模型约 196MB，见 lama_erase.py）。
   *
   *  flux 专治本地擦除擦不干净的三类：网点泡底（本地会把网点当文字整片抹平）、
   *  低对比 / 同亮度彩字（灰度阈值一个像素都抓不到）、free + 渐变背景。
   *  选型与实测数据见 docs/擦除模型选型调查.md。
   *
   *  掩码仍由本地那套泛洪 + 洞检测（或 CTD 模型掩码）给出，FLUX 只负责把掩码
   *  里的内容重画成周围的样子 —— 换引擎不换「擦哪儿」的定义。
   *
   *  代价：首次请求要加载模型约 3–9s（之后常驻显存）；模型约 2.6GB，
   *  需放在 server/model/flux2-klein/，缺失时 /health 的 flux.available 为 false。
   *
   *  'hybrid' = 混合：每一格先跑一次 dry-run 判据（本地擦除预不预测得干净），平底走
   *  本地、复杂背景走 FLUX。FLUX 那一路失败（没有 CUDA / 模型缺失 / 超时）时回落
   *  本地，所以没有独显的机器上混合引擎照样能用。 */
  eraseEngine: 'local' | 'flux' | 'hybrid' | 'lama';

  /** 没有 CUDA 时是否仍用 CPU 跑 FLUX（默认 false = 后端直接 503）。
   *
   *  FLUX 依赖 NVIDIA CUDA 独显。没有 CUDA 时后端默认立刻拒绝：CPU 上实测
   *  236s/框（4 步 × 56.6s/步），远超默认 180s 超时，闷头算完用户只会看到
   *  「这一格没擦」。
   *
   *  勾上后请求带 allow_cpu=1，前端把这一路的超时放宽到 10 分钟。代价：
   *  一页 10 框约 40 分钟，峰值约 4.3GB 系统内存（8GB 内存的机器可能换页）。 */
  fluxAllowCpu: boolean;

  /** FLUX 画布边长（默认 512，**只在 eraseEngine === 'flux' 时生效**）。
   *
   *  模型固定在「正方形画布」上跑：输入先缩到画布内（只缩不放）再反射补边，跑完
   *  裁掉补边缩放回原尺寸。所以画布越大 = 降采样越少 = 越清晰，但耗时与显存按面积
   *  涨（512 实测 5.5s/框、峰值 3.24 GiB）。
   *
   *  可选档位见 FLUX_CANVAS_TIERS（256~2048）。**照进擦除缓存键** —— 换档必须
   *  重新擦一遍，否则会拿旧档的结果冒充新档的。 */
  fluxCanvas: number;

  /** 「整页擦除」—— 默认关，**eraseEngine 为 'flux' 或 'hybrid' 时生效**。
   *
   *  开着时**右侧面板的「擦除本页 / 重新擦除」**不再一框一个 `/erase`，而是把**整张
   *  图**交给 FLUX 擦一遍（默认**不传掩码** = 整张输入都交给模型重画，模型仍以原图
   *  为条件，所以它自己把字擦掉），结果按页缓存；每一格的擦除底图从整页结果里裁，
   *  **框外保留原图**。一页只跑一次，之后任何框要擦都命中缓存。
   *
   *  **混合引擎**下只有 dry-run 判成 complex 的框归 FLUX 走整页（掩码强制只盖这些
   *  框，见 eraseWholePageBoxes），平底框照旧逐框走本地擦除；整页没跑成时退回逐框
   *  （FLUX 不行再落本地），不会整页停摆。
   *
   *  框内面板的单框「擦除原文」、多选批量擦除、解冻**不整页**：只擦选中的框。
   *
   *  整页结果回来后，本页所有可擦的框（非 AI 独占 / 非 AI 擦除底图 / 非 AI 重绘
   *  气泡 / 非冻结）都标记成已擦除 —— 所以「擦除本页」= 全页文字都被擦掉（混合下
   *  平底框各自逐框擦）。整页模式不看手动掩码，涂抹擦除被忽略。
   *
   *  喂法固定为「整页缩放」：整页缩到 512 一次跑完（实测约 5 秒/页），代价是框内
   *  是放大回来的，会发软。
   *
   *  整页结果只在内存，不落盘：刷新页面后第一次擦除要重跑整页。**「重新擦除」会
   *  丢掉这一页的缓存重跑**（见 useMangaEditor 的 invalidatePageErased）；其它重合成
   *  （改字 / 换字号 / 拖框）一律复用缓存。 */
  eraseWholePage: boolean;

  /** 「整页擦除」只擦框内 —— **进阶选项，默认关**，只在 eraseWholePage 打开时生效。
   *
   *  关着（默认）：整页擦除**不传掩码**，整张图都交给模型重画（见上）。
   *
   *  开着：整张图照样一次送去，但掩码只把**参与本次整页的框的擦除矩形整块涂白**
   *  （resolveEraseRect：框 ∪ 包住它的气泡 + 边距），模型只重画框内，框外一律保留
   *  原像素。
   *
   *  **为什么降级**：贴回只取框自己的 bbox，框外根本不贴回，所以掩码对最终画面基本
   *  没有可见影响；开着「框外涂白」时实测两者效果一样好。剩下的差别只有「模型认为
   *  哪里未知」这一层生成先验。混合引擎也不再强制打开 —— 它的路由由
   *  PageEraseResult.pageRegionIds 名单守住（平底框不裁整页结果），不靠掩码。
   *
   *  结果依赖框：整页结果记下这次掩码盖住了哪些矩形（PageEraseResult.covered）。
   *  某一格当前的擦除矩形不在里面（框被拖动 / 新增 / 解冻）→ 不许裁这份整页（那块
   *  没被重画，裁出来是原文，会叠字），**退回逐框擦这一格**；其余框照旧命中缓存。
   *  拖框**不会**重跑整页（那要 5~30s）；只有点「擦除本页 / 重新擦除」且目标框有没被
   *  盖住的，才会丢掉缓存重跑一次整页。
   *
   *  清晰度不变：整页仍压进同一个「FLUX 画布」档位，框内依旧是缩放回来的软结果。 */
  eraseWholePageBoxes: boolean;

  /** 「整页擦除」框外涂白 —— 默认关，**只在 eraseWholePage 打开时生效**。
   *
   *  开着时送去的**输入图**在各参与框的擦除矩形之外整片涂白，只保留框内的原图图案
   *  （与「使用全图遮罩模式」同一思路）。模型因此看不到框外的画面，也没有背景可抄，
   *  白底对话框 / 气泡不会被它整块填成背景。
   *
   *  代价：自由文字、拟声词、网点 / 渐变背景上的框没有参考可依，模型只会把文字那块
   *  涂白 —— 等于把 FLUX 擦除降级成「白底涂抹」。所以这是可选项，不替代上下文。
   *
   *  掩码照旧（方块掩码开就只重画框内；关着就整页重画，但只有框 bbox 会被贴回）。
   *  框外涂白后结果只在 `covered` 矩形里有信息，拖框 / 新增 / 解冻同样要重擦那一格。 */
  eraseWholePageWhiteOutside: boolean;

  /** 「框外涂白」时每个框外保留多少 px 原图 —— 0~64，默认 0（只在框外涂白打开时有意义）。
   *
   *  0 = 框外一个像素原图都不留（最初的行为）。大于 0 时，**保留区**比掩码矩形外扩
   *  这么多 px，掩码不动 —— 那一圈是模型看得见的已知上下文，气泡 / 对话框的轮廓靠它
   *  才认得出来（框只蹭到气泡一小条时，模型会把那一角当背景抹平）。
   *
   *  注意只扩保留区、不扩掩码：掩码跟着扩的话那一圈又变成「未知」，模型看不见。
   *  涂白模式下整页请求固定传 `flux_dilate=0`，否则后端默认的 17px 膨胀会把保留圈
   *  最里面那 ~8px 划进重画区吃掉。
   *
   *  取舍：圈越大越接近「不涂白」，模型把周围背景抄进框里的老问题会回来。 */
  eraseWholePageKeepRing: number;

  // Logic Switch
  useFullImageMasking: boolean; // Send full image with non-selected areas masked white
  useInvertedMasking: boolean; // New: Selected areas are masked white (AI generates BG), Orginal regions kept.
  fullImageOpaquePercent: number; // 0-100, default 99. Determines how much of the center is opaque before feathering starts.

  // Translation Mode Settings
  /**
   * 翻译阶段是否可用。
   *
   * **不再是独立开关**：它现在绑死在「启用漫画模块」（enableMangaMode）上，
   * 由 useConfig 的 setConfig 自动镜像 —— 漫画模块打开 = 翻译可用，关闭 = 翻译
   * 一起关。设置面板里没有这个开关，保留字段只是为了让所有既有读取点（管线、
   * DockActions 的按钮判定）不用改。
   */
  enableTranslationMode: boolean;
  sendMaskedContextForTranslation: boolean;
  /** 字体自动识别（嵌字）：翻译时让视觉模型一并判断每个区域原文的字体风格，
   *  并从 services/fontService 的内置字体库里挑一个，嵌字时按区域套用。
   *  关闭 = 所有区域统一用全局 editorFontFamily。只影响编辑器嵌字，
   *  AI 重绘模式由模型自己画字，不受此开关影响。 */
  enableFontAutoDetect: boolean;
  /** AI 翻译时是否自动判冻结 —— 默认关。
   *
   *  关着（默认）：翻译结果一律擦除原文 + 嵌字，**不因为「本地擦不干净」冻结任何框**。
   *  打开：恢复旧行为 —— 后端 dry-run 判成 complex（本地擦除预计擦不干净）的框不嵌字，
   *  译文留在冻结区（editorFrozenText），等 AI 重绘或手动解冻。只有「本地」引擎会判
   *  （FLUX / 混合专治复杂背景，见 useMangaEditor 的落库分支）。
   *
   *  只管**判据冻结**。两种技术性冻结不受它影响、照旧生效：AI 已经把中文画进图里的框
   *  （再排一遍会重影）、底图是 AI 重绘气泡的框。
   *
   *  与 enableEraseJudgedFreeze 无关：那个开关只控制发不发第二张「擦除对照」图；模型
   *  回传的 freeze 字段目前根本不参与落库。 */
  enableAiFreezeJudge: boolean;
  /** 擦除判定（翻译时）—— 默认关。
   *
   *  打开后，整页翻译会先把这一批框的原文擦一遍，把「擦除后的整页」作为**第二张
   *  图**、和标注原图一起发给翻译模型，让它在翻译的同时判断每个框擦得干不干净；
   *  判定「擦不干净」的框直接按冻结处理（译文照常给出，只是不嵌进图片）。
   *
   *  为什么值得多发一张图：今天「冻结」只看文字类型（拟声词 / 艺术字 / 压在复杂
   *  背景上），于是「其实擦得挺干净、可以正常排版」的框会被一并冻结掉。多一张图
   *  换回的就是这批框。
   *
   *  代价与前提：
   *   - token 大约翻倍（长边 1536 的整页在 Gemini 上约 +1030/页；自部署模型是
   *     prefill 变慢）；
   *   - 翻译前要先做 N 次擦除（后端 /erase 往返，离线走本地算法），整页慢几秒；
   *   - **翻译端点必须能收一条消息两张图**。不确定就别开 —— 不开在语义上就等于
   *     完全没有这个功能。
   *
   *  判定完全由模型负责：本地不设否决、不做二次判断 —— 送过去的第二张图就是全部
   *  证据。所以它的上限完全取决于模型的多模态能力（设置面板里标了这个前提）。
   *
   *  判定结果**复用既有的 `freeze` 字段**（两条规则取或），不新增任何落库字段：
   *  freeze=false 时下游本来就会把 editorErased 置 true 并排版，freeze=true 时本来
   *  就会冻结 —— 见 useMangaEditor 的落库分支。 */
  enableEraseJudgedFreeze: boolean;
  /** 框放大拼图（翻译时多发一张图）—— 默认关。
   *
   *  打开后，编辑器翻译（整页 / 单框 / 选区，都走 services/editorTranslate 那条管线）
   *  会额外发一张「拼图」：把每个编号框的内容单独裁出来、放大，按编号拼在一张图上。
   *
   *  为什么值得多发一张图：标注图是先按长边上限缩过再画的，小字（尤其竖排小字）
   *  在图上往往只剩几十个像素 —— 模型认错字、也判不准横排竖排。拼图把每个框单独
   *  放大，等于给模型一份「每个框的特写」。
   *
   *  编号画在每格图像区**上方**的红色条上，永远不压住框内文字（与标注图同一个规则）。
   *
   *  代价与前提：多一张图（token 增加，视拼图长边上限而定）；同时开着
   *  enableEraseJudgedFreeze 时，一条消息里会有三张图 —— 翻译端点必须收得下。
   *  与 sendMaskedContextForTranslation 不冲突：拼图只含框内像素，天然不泄露画面其余部分。 */
  enableRegionZoomSheet: boolean;
  /** 擦除判定的子开关：拟声词 / 音效字 / 语气词是否也按擦除效果决定冻结 —— 默认关。
   *
   *  关闭：这类文字照旧一律冻结（与不开擦除判定时完全一致）。
   *  打开：它们不再因为「是这类字」而冻结，改看擦除效果 —— 擦得干净就照常嵌字
   *  （freeze=false），有残留笔画 / 糊痕才冻结。译文无论如何照常给出。
   *
   *  **值会被记住**：主开关关掉并不清空它，只是让它不生效、面板上把这一行隐藏；
   *  主开关再打开时按上次的样子恢复（不会自动变成开、也不会被重置成关）。
   *
   *  所以「生效与否」是两者的**与**：`enableEraseJudgedFreeze &&
   *  enableEraseJudgedFreezeForSfx`。单独读这个字段判断不了任何事 —— 没有主开关
   *  就没有第二张对照图，它本来就无从生效。
   *
   *  它只放宽「拟声词」这一类。艺术字 / 装饰性文字仍照旧冻结 —— 那类的问题不是
   *  「擦不擦得干净」，而是标准字体还原不了（留给 AI 重绘的「翻译」场景处理）。 */
  enableEraseJudgedFreezeForSfx: boolean;
  /** 重绘标记（翻译时）—— 总开关，默认关。
   *
   *  打开后，翻译时额外让模型给**每个被冻结的框**标一个 `redrawIntent`：这一格之后
   *  交给 AI 重绘时该跑哪个场景。它解决的是：冻结框今天一律跟随全局「默认场景」，而
   *  默认场景只有一种 —— 艺术字和普通印刷体被送进同一个场景，总有一半是错的。
   *
   *  判断依据只有一条（**与擦除效果无关**）：标准字体能不能还原这段文字的观感。
   *  - 还原不了（艺术字 / 装饰字 / 花体，拟声词通常也在这一类）→ 见 enableMarkTranslateIntent
   *  - 能还原（普通印刷体）→ 见 enableMarkEraseIntent
   *
   *  只给**冻结**的框写标记：没冻结的框由编辑器嵌字、不会进 AI 重绘，标了也没用。
   *  总开关关着时什么都不写，冻结框继续跟随默认场景（与升级前一致）。 */
  enableAiRedrawIntentMarking: boolean;
  /** 重绘标记的子开关：把「标准字体还原不了观感」的框标成 `redrawIntent='translate'`
   *  —— 让 AI 把中文**画**上去。
   *
   *  它主要在全局默认场景**不是** translate 时才起作用（默认本来就是 translate），
   *  相当于给这类框上一道保险。 */
  enableMarkTranslateIntent: boolean;
  /** 重绘标记的子开关：把「标准字体就能还原」的框标成 `redrawIntent='erase'` ——
   *  让 AI 只把原文擦干净、留出干净底图，中文由编辑器用标准字体排上去。
   *
   *  这是重绘标记的主要收益：生图模型写中文偶尔出错字、字体也不受控，而「AI 擦底图 +
   *  编辑器嵌字」让两边各干自己最擅长的。消费端已经现成 —— AI 擦除产物一落地，编辑器
   *  就会把这个框解冻并排版（见 useMangaEditor 的 erased-base 效果）。
   *
   *  前提是该框真的冻结了，而「擦不干净」这件事：开着「擦除判定」时是看出来的，
   *  关着时只能由模型从文字类型猜。 */
  enableMarkEraseIntent: boolean;
  translationBaseUrl: string;
  translationApiKey: string;
  translationModel: string;
  /** 思考强度：作为 `reasoning_effort` 发给翻译端点。'none' = 不思考（最低档）。
   *  见 TranslationReasoningEffort。 */
  translationReasoningEffort: TranslationReasoningEffort;

  // Saved translation endpoints (OpenAI-compatible), same model as imageApiProfiles.
  translationApiProfiles: ApiProfile[];
  /** id of the preset the translation* fields currently mirror (null = custom). */
  activeTranslationApiProfileId: string | null;

  translationPrompt: string;
  /** User's custom prompt for translation WITHOUT masked context (cached) */
  translationPromptNoContext?: string;
  /** User's custom prompt for translation WITH masked context (cached) */
  translationPromptWithContext?: string;
  /**
   * 编辑器（整页翻译 / 翻译选中框）的系统提示词**模板**。
   * '' = 用内置默认（services/editorTranslate.ts → EDITOR_TRANSLATION_PROMPT_TEMPLATE）。
   *
   * 与翻译模式那条不同，编辑器这条是「带占位符的模板」：区域清单、字体识别规则、
   * 规则编号、输出格式示例都是运行时才有的，所以用 {{regions}} / {{fontRule}} /
   * {{nJson}} / {{nEvery}} / {{outputFormat}} 标记插值位置；模板里没写哪个占位符，
   * 对应那一段就不会出现。
   */
  editorTranslationPrompt?: string;

  /** 必须翻译: the redraw pipeline only touches regions whose translation has
   *  already been filled in (image-level cache in full-image-masking mode).
   *  Regions without one are skipped — left 'pending', not failed — and are
   *  re-checked on the next retry round / next run, so the user can run the
   *  translate stage whenever and then hit generate. Requires
   *  enableTranslationMode. */
  requireTranslationForGeneration: boolean;

  /** 重绘前翻译 (legacy behaviour, opt-in): when on together with
   *  enableTranslationMode, the redraw pipeline fills a missing translation
   *  inline (one extra translation call, cached like the translate stage would)
   *  and then paints with it as context — instead of redrawing without it and
   *  waiting for the separate 「翻译」 stage. Off by default: the two stages are
   *  decoupled and redraw only consumes the existing cache. While on it
   *  supersedes requireTranslationForGeneration's skip (a missing translation
   *  is auto-filled rather than waited for). */
  translateBeforeRedraw: boolean;

  /** 术语表 v2：已选定标准的术语，之后新翻页再出现该术语的其他译名时，
   *  自动替换成已选译名（本地字符串替换 + 重排，无 API 调用）。
   *  见 services/glossaryBook.ts / hooks/useGlossary.ts。 */
  glossaryAutoUnify: boolean;
  /** 整批翻译结束后自动发起一次「AI 选择标准译名」（纯文本调用，只处理有多种
   *  译名且尚未人工选择的术语）。默认关：这是一次 API 调用，由用户决定。 */
  glossaryAutoAiSelect: boolean;

  /** 把发给 AI 的图片先处理一遍再发送（关掉 = 直发原图）。做两件事，各管一段：
   *
   *  1. **长边上限**（`aiPayloadTranslationMaxPx`）：超了就等比缩像素。**这一步才
   *     真正省 token** —— 视觉模型的输入 token 是「解码后像素尺寸」的函数，跟文件
   *     多大毫无关系。一张 2480×3508 的整页在 Gemini 上要 20 块 768 tile（≈5160
   *     token），缩到长边 1536 只剩 4 块（≈1032）；6000×8000 更是从 88 块掉到 2 块。
   *  2. **目标体积**（`aiPayload*TargetKB`）：二分 WebP 质量压字节数。省的是上传
   *     时间 / 网关体积上限 / 浏览器内存，**不省 token**。
   *
   *  顺序很重要：先缩尺寸，压体积就轻松达标（长边 1536 的 WebP 在 q=0.92 多半就
   *  过线），不会为了凑体积把质量一路探到下限 —— 只压体积时，6000×8000 要凑
   *  500KB 的结局是「字糊了，体积还没达标」。 */
  enableAiPayloadCompression: boolean;
  /** 发给**翻译** API 的图片长边上限（px）。**默认 0 = 不限**（原分辨率直发，与
   *  升级前完全一致）—— 这是个纯权衡项，不由代码替用户决定。
   *
   *  只作用于「读字」那几张图：编辑器整页翻译的标注图、翻译模式的整页 / 切片、
   *  重绘前翻译的内联 payload 与它的遮罩上下文 —— 都是纯读任务，缩了只掉清晰度，
   *  不牵动任何几何。
   *
   *  重绘 payload 不吃这个值：AI 按输入分辨率出图，缩了再贴回原框就是模糊；全图
   *  遮罩模式下返回的整页还要按 `paddingInfo` 去 pad，缩了直接算错。
   *
   *  调参参考（设置面板上写的是同一套）：
   *  - 常用值 **2048 / 1536 / 1280**（更小 = 更省 token、字更小）；
   *  - 300dpi 页面上 45px 高的字，长边 1536 时剩约 20px（够读），1280 剩 16px
   *    （假名开始出错），1024 剩 13px 基本读不准；
   *  - 本项目已有的尺子：检测上传上限 1500、预览上限 2048；
   *  - **最可靠的判据是「发送记录」**：那里能看到真正发出去的图、它的真实 w×h 和
   *    实际生效的上限。字糊了就调大 —— 比任何换算公式都准。 */
  aiPayloadTranslationMaxPx: number;
  /** Target size in KB for the translation API payload + context image. */
  aiPayloadTranslationTargetKB: number;
  /** Target size in KB for the redraw (image edit) API payload. */
  aiPayloadRedrawTargetKB: number;
}

export enum ProcessingStep {
  IDLE = 'IDLE',
  CROPPING = 'CROPPING',
  API_CALLING = 'API_CALLING',
  STITCHING = 'STITCHING',
  DONE = 'DONE',
}

// =====================================================================
// 术语表 v2（workspace 级，见 services/glossaryBook.ts）
//
// 翻译不注入术语：每页翻译返回本页出现的术语（原文 + 本页实际译名），
// 按原文聚合成树 —— 一个 key 挂多个译名变体。人工或 AI 从变体里选定标准
// 译名后，本地替换统一所有锚定框的译文（不重新翻译）。
// =====================================================================

/** 一个译名变体出现位置的锚点。 */
export interface GlossaryRef {
  imageId: string;
  regionId: string;
}

/** 一个译名变体 + 它出现过的所有锚点（频次 = refs.length）。 */
export interface GlossaryVariant {
  value: string;
  refs: GlossaryRef[];
  /**
   * 用户自己填的译名槽位（每术语最多一个）：AI 译名之外的手写译名。
   *
   * 与 AI 变体走完全相同的选定 / 统一替换路径，但：
   *  - 不参与 AI 选择的候选（模型只从它自己译出的变体里挑，见 aiVariants）；
   *  - 不新建统计分支：之后某页的译名恰好等于它时，只往这个槽位叠加锚点，
   *    不会在同一条术语下出现两个同值变体；
   *  - 导出 / 导入 / 会话持久化照常保留这个标记。
   */
  custom?: boolean;
}

/**
 * 一条术语：原文 key + 翻译中实际出现过的译名变体（可含一个用户自定义槽位）。
 * selected = 选定的标准译名下标（variants 内）；null = 尚未统一。
 * note = AI 选择时给的理由（可选，仅展示）。
 */
export interface GlossaryTerm {
  key: string;
  variants: GlossaryVariant[];
  selected: number | null;
  note?: string;
}