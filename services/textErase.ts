/**
 * Pure-frontend text erasure for manga regions — a TypeScript port of the
 * comic-text-translator-lite `whiten_regions.py` selective-erase algorithm.
 *
 * The Python original uses OpenCV; every primitive is reproduced here on
 * canvas ImageData:
 *
 * 1. FLAT CENTER SEEDS (_flat_seeds_center): spiral out from the crop center
 *    and pick up to 5 seeds whose 3x3 patch is flat (std < 10) and within ±40
 *    of the centre region's median luminance (the text-bearing surface) —
 *    avoids seeding a flood fill on top of a text stroke, which would mark
 *    the strokes as background.
 *
 * 2. BACKGROUND (multi-seed FIXED_RANGE flood fill): border pixels plus the
 *    flat center seeds each expand through pixels within `tolerance` of THAT
 *    seed's color. Tolerance follows the Python ladder (40 → 24 → 14): the
 *    first level whose background area fraction is sane [0.08, 0.92] wins;
 *    otherwise the largest fill is used (leaky outlines / gradient breaks).
 *
 * 3. HOLES = TEXT: pixels that are neither background nor reachable from the
 *    crop border without crossing background are text strokes. The
 *    border-reachable "outside" set (bubble outlines, neighbouring art) is
 *    the Python `ext` mask and is never touched.
 *
 * 4. DILATION: the text mask grows up to 2 fringe rounds into pixels that
 *    are not background and sit closer to the text colour than to the
 *    surrounding background colour (anti-aliased stroke edges) — the
 *    background mask blocks growth, mirroring `m &= ~ext`.
 *
 * 5. INPAINT: OpenCV's TELEA is replaced by an onion-peel diffusion fill —
 *    masked pixels are filled layer by layer from the average of their
 *    already-known 4-neighbours. On flat bubble interiors it converges to
 *    the flat background colour; on gradient / art backgrounds it follows
 *    the surrounding colours instead of stamping one flat block.
 *    A final residue pass catches faint stroke remnants near the filled area.
 *
 * 6. 取色（可选，见 EraseStats）：本文件的本地算法用掩码均值量色，**只**服务于
 *    「批量吸管」（App.tsx 的 measureOnly）。编辑器「自动取色」不认它 —— 只用
 *    后端 /erase 响应头里、由 comic-text-detector 掩码量出的墨色。
 *
 * Works on a region crop canvas in place. Crops are small (text boxes), so
 * the O(n) pixel loops are fast enough for interactive use.
 */

interface EraseOptions {
  /** Base tolerance (ladder start) for background flood fill. */
  tolerance?: number;
  /** Region kind: decides the seed strategy of the local fallback below. */
  kind?: EraseKind;
  /** Text-mask dilation radius sent to the backend (whiten_regions.py: 5). */
  dilate?: number;
  /** Inpaint radius sent to the backend (whiten_regions.py: 7). */
  inpaintRadius?: number;
  /**
   * 只量色、不擦除：算完文字掩码的统计值立刻返回，跳过 inpaint / 残留清理
   * 这些纯为了"输出干净图"的步骤。批量吸管取色用它 —— 它只要墨色，不需要画面。
   *
   * 后端路径还把它当「允许自跑 comic-text-detector 补掩码」的许可证（见
   * 编辑器自动取色的后台补色，mangaEditor.measureRegionInk）。
   */
  measureOnly?: boolean;
  /**
   * 外部文字掩码（comic-text-detector，见 Region.textMask）：**base64 PNG，
   * 尺寸必须与传入的 canvas 完全一致**（调用方负责裁剪/缩放对齐）。仅后端
   * 路径使用——后端把它与洞检测结果取并集；本地兜底算法忽略它。
   */
  maskPng?: string;
  /** 自动取色：告诉后端这段 ROI 需要返回墨色（有 maskPng / inkMaskPng 时才量得
   *  出来）。**不许诺后端替你跑模型** —— 补推理只由 measureOnly 触发。只有
   *  Python 后端路径认它，本地兜底忽略。 */
  wantInk?: boolean;
  /** 取色专用掩码（base64 PNG，与 canvas 同尺寸）。与 maskPng 分开传：
   *  「文字掩码精准擦除」关着时 maskPng 不发，但自动取色仍需要模型轮廓。 */
  inkMaskPng?: string;
  /**
   * 擦除引擎：'local'（默认，后端 flood fill + inpaint）| 'flux'（FLUX.2 klein 4B）
   * | 'hybrid'（混合：平底走本地、复杂背景走 FLUX）| 'lama'（big-lama，CPU 可跑，
   * 无需显卡，比本地慢、比 FLUX 快）。
   * flux / lama 都比本地慢，所以超时也放宽。
   * 'hybrid' 的路由在 mangaEditor.eraseRegionRoi 里做（先跑 dry-run 判据），到
   * 这里时已经被解析成 'local' / 'flux' 之一 —— 本文件只认这三种具体引擎。
   * 见 docs/擦除模型选型调查.md。
   */
  engine?: EraseEngine;
  /**
   * 无 CUDA 时仍用 CPU 跑 FLUX（见 AppConfig.fluxAllowCpu）。默认 false = 后端
   * 直接 503；带上后超时从 180s 放宽到 10 分钟（CPU 实测 236s/框）。
   */
  allowCpu?: boolean;
  /**
   * 整块擦除（FLUX 那一路恒定如此）：声明 maskPng 是整格掩码，只圈「擦哪儿」、
   * 绝不当取色域（整格里大半是底色，量出来的墨色就是底色）。
   * 本地兜底算法不认掩码，这一档只在后端路径生效。
   */
  wholeBox?: boolean;
  /**
   * 「整页擦除」（见 AppConfig.eraseWholePage）：**不传掩码**，整张输入都交给模型
   * 重画（后端送进 pipeline 的掩码全白，模型仍以原图 latent 为条件，所以它看得见
   * 原图、自己把字擦掉）。仅 `engine === 'flux'` 有效。
   */
  noMask?: boolean;
  /**
   * FLUX 画布边长（见 AppConfig.fluxCanvas / FLUX_CANVAS_TIERS）。省略 = 512。
   * 仅 `engine === 'flux'` 有效；后端会按 16 的倍数取整并夹在 256~2048 之间。
   * 超时跟着档位放大（见 fluxTimeoutMs）。
   */
  canvas?: number;
  /**
   * FLUX 掩码膨胀（后端 `flux_dilate`，默认 17 = 17×17 椭圆核，每侧约 8px）。
   * 省略 = 用后端默认值。「整页 + 框外涂白」传 0：掩码严格等于框矩形，框外保留的
   * 那一圈原图才是模型看得见的上下文（膨胀会把它划进重画区吃掉）。
   */
  fluxDilate?: number;
}

/**
 * FLUX 这一路的超时。默认档 512 给 180s（实测 5.5s/框，留足首次加载模型的余量）；
 * 画布越大越慢，按边长线性放大并封顶 10 分钟。勾了「无 CUDA 时仍用 CPU 跑」直接
 * 10 分钟（CPU 实测 236s/框，180s 必超时）。
 */
export const fluxTimeoutMs = (canvas = 512, allowCpu = false): number =>
  allowCpu ? 600000 : Math.min(600000, Math.round(180000 * Math.max(1, canvas / 512)));

/**
 * LaMa 这一路的超时。CPU 单框通常 0.3–2s（ROI 越大越慢），首次请求还要加载
 * 约 196MB 的 TorchScript 模型（约 1–3s）；给 120s 留足余量。
 */
export const lamaTimeoutMs = (): number => 120000;

const DEFAULT_TOLERANCE = 40;
const DEFAULT_DILATE = 5;
const DEFAULT_INPAINT_RADIUS = 7;

/** Region kind for the backend eraser: bubble interior vs free-standing text. */
export type EraseKind = 'bubble' | 'free';

/**
 * 擦除引擎（AppConfig.eraseEngine）：
 *  - 'local'  后端 flood fill 洞检测 + OpenCV inpaint，5–30ms/框
 *  - 'flux'   FLUX.2 klein 4B，约 5.5s/框（需要 NVIDIA 显卡）
 *  - 'hybrid' 混合：先跑 dry-run 判据，平底走本地、复杂背景走 FLUX
 *    （路由在 mangaEditor.eraseRegionRoi，本文件只认其余三种具体引擎）
 *  - 'lama'   big-lama（TorchScript），CPU 可跑，无需显卡
 */
export type EraseEngine = 'local' | 'flux' | 'hybrid' | 'lama';

/**
 * 擦除时量到的原文取色结果。
 *
 * textColor 只有后端 /erase 会返回（响应头，body 保持 image/png 二进制）：
 * 后端用 comic-text-detector 掩码圈出笔画再聚类取色。「自动取色」只认这个值；
 * 本地兜底算法不返回 textColor，后端不在线时自动取色直接失效、沿用原字色。
 */
export interface EraseStats {
  /** 文字主色 '#rrggbb'。 */
  textColor?: string;
  /** 文字所在底色 '#rrggbb'。 */
  bgColor?: string;
  /** 文字像素占 ROI 的比例（0~1）：过低说明样本不可靠。 */
  textRatio?: number;
}

/** 擦除结果。`ok=false` = 这一路没拿到可用输出（离线/超时/坏响应/被中断），调用方
 *  应换下一路策略；`stats` 只在真的量到文字时才有。 */
export interface EraseOutcome {
  ok: boolean;
  stats?: EraseStats;
  /** 这次是被「中断擦除」闸门拦下 / abort 掉的（区别于后端报错）。 */
  aborted?: boolean;
}

// ── 「中断擦除」闸门 ──────────────────────────────────────────────────────
//
// FLUX 一框 5.5s，误点一堆擦除后只能硬等。闸门是一个模块级的「停」标志 + 一个
// AbortController：abort 之后**正在飞的**请求立刻 abort、**之后排队的**请求直接
// 不发（返回 ok=false），直到某次显式擦除动作调 resumeEraseRequests() 放行。
//
// 刻意做成模块级而不是随请求传 signal：/erase 的调用点散在合成器、预擦除整页、
// 后台补色里，闸门必须对它们一视同仁；而且「中断」要跨请求持续生效（队列里还没
// 发出去的也要一起停），单次 signal 做不到。
//
// 只拦真擦除：`assessEraseViaBackend`（dry_run=1 判据）不经过这里。
let eraseStopped = false;
let eraseGate: AbortController | null = null;

/** 中断：正在飞的与之后排队的 /erase 请求全部作废。 */
export const abortEraseRequests = (): void => {
  eraseStopped = true;
  eraseGate?.abort();
  eraseGate = null;
};

/** 放行（用户显式发起一次擦除动作时调用）。 */
export const resumeEraseRequests = (): void => {
  eraseStopped = false;
  eraseGate = new AbortController();
};

/** 当前是否处于「已中断」状态（队列据此收手，不再继续排新请求）。 */
export const isEraseStopped = (): boolean => eraseStopped;

/**
 * Erase via the unified Python backend (`POST {base}/erase`, OpenCV
 * flood-fill + TELEA inpaint — the same algorithm this file's local
 * fallback approximates). `ok=false` on any failure (offline, timeout, bad
 * payload) and the caller falls back to the local algorithm.
 *
 * 后端顺带把实测取色放在响应头（X-Text-Color / X-Bg-Color / X-Text-Ratio）。
 * 跨域下要读到这些头，后端必须在 CORS 里 expose_headers（见 server/app.py）。
 */
export const eraseTextInCanvasViaBackend = async (
  canvas: HTMLCanvasElement,
  backendBaseUrl: string,
  kind: EraseKind,
  options: EraseOptions = {},
  timeoutMs = 20000
): Promise<EraseOutcome> => {
  // 「中断擦除」闸门：中断期间排队的请求一个都不发（见文件顶部）。
  if (eraseStopped) return { ok: false, aborted: true };

  const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/png'));
  if (!blob) return { ok: false };

  const form = new FormData();
  form.append('image', blob, 'crop.png');
  form.append('kind', kind);
  form.append('dilate', String(options.dilate ?? DEFAULT_DILATE));
  form.append('inpaint_radius', String(options.inpaintRadius ?? DEFAULT_INPAINT_RADIUS));
  if (options.maskPng) {
    form.append('mask', options.maskPng);
  }
  if (options.inkMaskPng) {
    form.append('ink_mask', options.inkMaskPng);
  }
  if (options.wholeBox) form.append('full_box', '1');
  if (options.noMask) form.append('no_mask', '1');
  if (options.wantInk) form.append('want_ink', '1');
  if (options.engine === 'flux' || options.engine === 'lama') {
    form.append('engine', options.engine);
  }
  if (options.engine === 'flux' && options.canvas) {
    form.append('flux_canvas', String(options.canvas));
  }
  if (options.engine === 'flux' && options.fluxDilate !== undefined) {
    form.append('flux_dilate', String(options.fluxDilate));
  }
  // 头铁开关：没它时后端在没有 CUDA 的机器上直接 503（见 server/app.py）。
  if (options.engine === 'flux' && options.allowCpu) form.append('allow_cpu', '1');
  // 显式「只为取色」：只有这种请求允许后端在没有掩码时自己跑 CTD（2.4s/次）。
  // 普通擦除请求即便带 want_ink 也不会触发，否则每次擦除凭空多两秒多。
  if (options.measureOnly) form.append('measure_only', '1');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  // 中断闸门：点「中断」时正在飞的请求立刻 abort（超时仍由自己的 controller 管）。
  const gate = eraseGate;
  const onGateAbort = () => ctrl.abort();
  gate?.signal.addEventListener('abort', onGateAbort);
  try {
    const resp = await fetch(`${backendBaseUrl.replace(/\/+$/, '')}/erase`, {
      method: 'POST',
      body: form,
      mode: 'cors',
      signal: ctrl.signal,
    });
    if (!resp.ok) return { ok: false };
    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.includes('image')) return { ok: false };

    // 取色元数据（后端在响应头里回带；没有文字 / 旧版后端时为空）
    const ratio = parseFloat(resp.headers.get('X-Text-Ratio') || '');
    const rawStats: EraseStats = {
      textColor: resp.headers.get('X-Text-Color') || undefined,
      bgColor: resp.headers.get('X-Bg-Color') || undefined,
      textRatio: Number.isFinite(ratio) ? ratio : undefined,
    };
    const stats = rawStats.textColor || rawStats.bgColor ? rawStats : undefined;

    const bmp = await createImageBitmap(await resp.blob());
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return { ok: false, stats };
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    return { ok: true, stats };
  } catch {
    return { ok: false, aborted: eraseStopped };
  } finally {
    gate?.signal.removeEventListener('abort', onGateAbort);
    clearTimeout(timer);
  }
};

/**
 * 「本地擦除能不能擦干净」的判据（后端 `/erase?dry_run=1`，**不 inpaint**）。
 *
 * 走的是与真正擦除同一套底色泛洪 + 洞检测，只是省掉最贵的 inpaint，所以判据
 * 与实际擦除效果同源。调用方据此决定这一格是「擦除 + 嵌字」还是「冻结等 AI
 * 重绘」（见 services/mangaEditor.ts → assessRegionErase）。
 *
 * 任何失败（后端不在线 / 超时 / 坏响应 / 老后端不认 dry_run）都返回 null ——
 * 调用方按「判不出来」处理，绝不因为一个增强功能把主流程绊倒。
 */
export interface EraseAssessment {
  verdict: 'flat' | 'complex';
  /** 判成 complex 的原因（bg-not-flat / bg-not-found），仅供排查。 */
  reasons: string[];
  /** 底色区 R 的中位色 —— 冻结框批量「实测底色平铺」直接用它。 */
  bgColor?: string;
  textColor?: string;
  bgFrac?: number;
  bgStd?: number;
  textRatio?: number;
}

export const assessEraseViaBackend = async (
  canvas: HTMLCanvasElement,
  backendBaseUrl: string,
  kind: EraseKind,
  options: { maskPng?: string; timeoutMs?: number } = {}
): Promise<EraseAssessment | null> => {
  const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/png'));
  if (!blob) return null;

  const form = new FormData();
  form.append('image', blob, 'crop.png');
  form.append('kind', kind);
  form.append('dry_run', '1');
  if (options.maskPng) form.append('mask', options.maskPng);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 20000);
  try {
    const resp = await fetch(`${backendBaseUrl.replace(/\/+$/, '')}/erase`, {
      method: 'POST',
      body: form,
      mode: 'cors',
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data?.success || (data.verdict !== 'flat' && data.verdict !== 'complex')) return null;
    return {
      verdict: data.verdict,
      reasons: Array.isArray(data.reasons) ? data.reasons : [],
      bgColor: typeof data.bg_color === 'string' ? data.bg_color : undefined,
      textColor: typeof data.text_color === 'string' ? data.text_color : undefined,
      bgFrac: typeof data.bg_frac === 'number' ? data.bg_frac : undefined,
      bgStd: typeof data.bg_std === 'number' ? data.bg_std : undefined,
      textRatio: typeof data.text_ratio === 'number' ? data.text_ratio : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Smart erase: try the backend first (best quality), fall back to the local
 * pure-frontend algorithm when the backend is unreachable. Either path also
 * reports the ink colour it measured (see EraseStats).
 */
export const eraseTextInCanvasAuto = async (
  canvas: HTMLCanvasElement,
  backendBaseUrl: string | undefined,
  kind: EraseKind,
  options: EraseOptions = {}
): Promise<EraseOutcome> => {
  if (backendBaseUrl) {
    // FLUX 慢得多（5.5s/框 + 首次加载 3–9s），默认 20s 超时不够。
    // 勾了「无 CUDA 时仍用 CPU 跑」再放到 10 分钟：CPU 实测 236s/框，180s 必超时。
    const res = await eraseTextInCanvasViaBackend(
      canvas, backendBaseUrl, kind, options,
      options.engine === 'flux'
        ? fluxTimeoutMs(options.canvas, options.allowCpu)
        : options.engine === 'lama'
          ? lamaTimeoutMs()
          : 20000
    );
    if (res.ok) return res;
    // 显式选了 FLUX / LaMa 就不悄悄回落到本地算法：用户点这些选项就是为了看
    // 模型效果，失败时拿本地结果顶替会让人误以为模型擦得不好。返回 ok=false，
    // 调用方按「这一格没擦」处理。
    if (options.engine === 'flux' || options.engine === 'lama') {
      if (!res.aborted) console.error(`${options.engine === 'lama' ? 'LaMa' : 'FLUX'} erasure failed (backend returned non-image / error)`);
      return { ok: false, aborted: res.aborted };
    }
    // 本地引擎撞上「中断擦除」闸门：同样不回落（用户明确说了别擦）。
    if (res.aborted) return { ok: false, aborted: true };
    console.warn('Backend erasure unavailable, falling back to local algorithm');
  }
  // 自动取色只认后端量出来的墨色（后端用 comic-text-detector 掩码取样）。
  // 本地兜底只负责把画面擦干净，它的统计值只服务于「批量吸管」（App.tsx 直接
  // 调 eraseTextInCanvas 的 measureOnly），绝不喂给合成器 —— 否则后端一掉线
  // 就把嵌字涂成被描边稀释的淡色。
  eraseTextInCanvas(canvas, { ...options, kind });
  return { ok: true };
};

/**
 * 本地兜底擦除。返回自己量到的统计值（文字/底色取掩码像素均值）—— 精度不如
 * 后端的逐通道中位数，但足够撑住「后端不在线时自动取色也不至于完全失效」。
 */
export const eraseTextInCanvas = (
  canvas: HTMLCanvasElement,
  options: EraseOptions = {}
): EraseStats | null => {
  const baseTol = options.tolerance ?? DEFAULT_TOLERANCE;
  const kind = options.kind ?? 'bubble';
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const w = canvas.width;
  const h = canvas.height;
  if (w < 4 || h < 4) return null;

  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  const n = w * h;

  const packedAt = (idx: number): number => {
    const o = idx * 4;
    return (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
  };

  const colorDistToPacked = (idx: number, packed: number): number => {
    const o = idx * 4;
    return Math.max(
      Math.abs(data[o] - ((packed >> 16) & 0xff)),
      Math.abs(data[o + 1] - ((packed >> 8) & 0xff)),
      Math.abs(data[o + 2] - (packed & 0xff))
    );
  };

  const lumAt = (idx: number): number => {
    const o = idx * 4;
    return 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  };

  // ---------------------------------------------------------------------
  // Flat center seeds (Python `_flat_seeds_center`): spiral from the centre,
  // accept 3x3 patches with std < 10 whose mean is within ±40 of the CENTRE
  // REGION's median luminance. The centre region (not the whole crop) is the
  // reference because art outside the box skews a whole-crop median (black
  // narration box on a bright scene, grey bubbles) and used to flip the
  // polarity onto the text strokes; ±40 around the surface tone works for
  // black / white / mid-grey backgrounds alike.
  // ---------------------------------------------------------------------
  const flatCenterSeeds = (maxSeeds = 5): number[] => {
    const cx = w >> 1;
    const cy = h >> 1;
    const qx = w >> 2;
    const qy = h >> 2;
    const lums: number[] = [];
    for (let yy = qy; yy < Math.max(qy + 1, h - qy); yy++) {
      for (let xx = qx; xx < Math.max(qx + 1, w - qx); xx++) {
        lums.push(lumAt(yy * w + xx));
      }
    }
    lums.sort((a, b) => a - b);
    const base = lums[lums.length >> 1];

    const seeds: number[] = [];
    const step = Math.max(2, Math.min(h, w) / 10) | 0;
    const rMax = Math.min(h, w) >> 1;
    for (let r = 0; r < rMax && seeds.length < maxSeeds; r += step) {
      const nAng = r === 0 ? 1 : 8;
      for (let k = 0; k < nAng && seeds.length < maxSeeds; k++) {
        const ang = (k * 2 * Math.PI) / nAng;
        const x = Math.round(cx + r * Math.cos(ang));
        const y = Math.round(cy + r * Math.sin(ang));
        if (x < 1 || x >= w - 1 || y < 1 || y >= h - 1) continue;
        // 3x3 patch statistics
        let sum = 0;
        let sumSq = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const l = lumAt((y + dy) * w + (x + dx));
            sum += l;
            sumSq += l * l;
          }
        }
        const mean = sum / 9;
        const std = Math.sqrt(Math.max(0, sumSq / 9 - mean * mean));
        if (std < 10 && Math.abs(mean - base) <= 40) seeds.push(y * w + x);
      }
    }
    if (seeds.length === 0) seeds.push(cy * w + cx);
    return seeds;
  };

  // ---------------------------------------------------------------------
  // Multi-seed FIXED_RANGE flood fill: 1 = background.
  //
  // Seed policy follows the Python original per kind:
  //   free   → border seeds (Python seeds the 4 edge midpoints): text sits on
  //            an art background that reaches the crop border.
  //   bubble → flat centre seeds only: the ROI now contains the bubble outline
  //            and outside background, so seeding the border would mark the
  //            outside as background and turn the whole bubble interior (and
  //            possibly the outline) into a "text hole".
  // ---------------------------------------------------------------------
  const floodBackground = (
    tolerance: number,
    seedBorder: boolean
  ): { bg: Uint8Array; count: number } => {
    const bg = new Uint8Array(n);
    const seedColor = new Int32Array(n);
    const queue: number[] = [];
    const pushSeed = (idx: number) => {
      if (bg[idx] !== 0) return;
      bg[idx] = 1;
      seedColor[idx] = packedAt(idx);
      queue.push(idx);
    };

    if (seedBorder) {
      for (let x = 0; x < w; x++) {
        pushSeed(x);
        pushSeed((h - 1) * w + x);
      }
      for (let y = 0; y < h; y++) {
        pushSeed(y * w);
        pushSeed(y * w + w - 1);
      }
    }
    for (const s of flatCenterSeeds()) pushSeed(s);

    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      const sc = seedColor[cur];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      if (cx > 0 && bg[cur - 1] === 0 && colorDistToPacked(cur - 1, sc) <= tolerance) {
        bg[cur - 1] = 1; seedColor[cur - 1] = sc; queue.push(cur - 1);
      }
      if (cx < w - 1 && bg[cur + 1] === 0 && colorDistToPacked(cur + 1, sc) <= tolerance) {
        bg[cur + 1] = 1; seedColor[cur + 1] = sc; queue.push(cur + 1);
      }
      if (cy > 0 && bg[cur - w] === 0 && colorDistToPacked(cur - w, sc) <= tolerance) {
        bg[cur - w] = 1; seedColor[cur - w] = sc; queue.push(cur - w);
      }
      if (cy < h - 1 && bg[cur + w] === 0 && colorDistToPacked(cur + w, sc) <= tolerance) {
        bg[cur + w] = 1; seedColor[cur + w] = sc; queue.push(cur + w);
      }
    }
    let count = 0;
    for (let i = 0; i < n; i++) count += bg[i];
    return { bg, count };
  };

  // Tolerance ladder (Python: 40 → 22 → 12 with area sanity check).
  let bg: Uint8Array | null = null;
  let bestBg: Uint8Array | null = null;
  let bestCount = -1;
  const ladder = [baseTol, Math.round(baseTol * 0.6), Math.round(baseTol * 0.35)];
  for (const tol of ladder) {
    let res = floodBackground(tol, kind === 'free');
    // Bubble with very dense text: every flat centre seed may have landed on a
    // stroke, leaving (almost) no background. Retry with border seeds instead
    // of erasing nothing.
    if (kind === 'bubble' && res.count < n * 0.02) {
      const alt = floodBackground(tol, true);
      if (alt.count > res.count) res = alt;
    }
    if (res.count > bestCount) {
      bestCount = res.count;
      bestBg = res.bg;
    }
    const frac = res.count / n;
    if (frac >= 0.08 && frac <= 0.92) {
      bg = res.bg;
      break;
    }
  }
  if (!bg) bg = bestBg!;
  // Practically everything is background → no text to erase.
  if (bestCount >= n * 0.995) return null;

  // ---------------------------------------------------------------------
  // Outside pass (Python `ext`): non-background reachable from the border —
  // bubble outlines and neighbouring art. 4-connectivity keeps diagonally
  // touching strokes out of ext, just like the original.
  // ---------------------------------------------------------------------
  const state = new Uint8Array(n); // 1 = background, 2 = outside
  state.set(bg);
  {
    const queue: number[] = [];
    const pushOutside = (idx: number) => {
      if (state[idx] === 0) {
        state[idx] = 2;
        queue.push(idx);
      }
    };
    for (let x = 0; x < w; x++) {
      pushOutside(x);
      pushOutside((h - 1) * w + x);
    }
    for (let y = 0; y < h; y++) {
      pushOutside(y * w);
      pushOutside(y * w + w - 1);
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      if (cx > 0) pushOutside(cur - 1);
      if (cx < w - 1) pushOutside(cur + 1);
      if (cy > 0) pushOutside(cur - w);
      if (cy < h - 1) pushOutside(cur + w);
    }
  }

  // Remaining state-0 pixels are interior holes = text.
  const mask = new Uint8Array(n);
  let hasText = false;
  for (let i = 0; i < n; i++) {
    if (state[i] === 0) {
      mask[i] = 1;
      hasText = true;
    }
  }
  if (!hasText) return null;

  // ---------------------------------------------------------------------
  // Connected components on the text mask → per-component text / adjacent
  // background average colours (used for the fringe-closeness criterion).
  // ---------------------------------------------------------------------
  const compId = new Int32Array(n).fill(-1);
  let compCount = 0;
  const bgR: number[] = [];
  const bgG: number[] = [];
  const bgB: number[] = [];
  const bgN: number[] = [];
  const fgR: number[] = [];
  const fgG: number[] = [];
  const fgB: number[] = [];
  const fgN: number[] = [];
  {
    const compQueue: number[] = [];
    for (let i = 0; i < n; i++) {
      if (mask[i] !== 1 || compId[i] !== -1) continue;
      const id = compCount++;
      bgR[id] = 0; bgG[id] = 0; bgB[id] = 0; bgN[id] = 0;
      fgR[id] = 0; fgG[id] = 0; fgB[id] = 0; fgN[id] = 0;
      compId[i] = id;
      compQueue.length = 0;
      compQueue.push(i);
      for (let head = 0; head < compQueue.length; head++) {
        const cur = compQueue[head];
        const cx = cur % w;
        const cy = (cur / w) | 0;
        const o = cur * 4;
        fgR[id] += data[o]; fgG[id] += data[o + 1]; fgB[id] += data[o + 2]; fgN[id]++;
        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx < w - 1 ? cur + 1 : -1,
          cy > 0 ? cur - w : -1,
          cy < h - 1 ? cur + w : -1,
        ];
        for (const nb of neighbors) {
          if (nb < 0) continue;
          if (mask[nb] === 1 && compId[nb] === -1) {
            compId[nb] = id;
            compQueue.push(nb);
          } else if (state[nb] === 1) {
            const bo = nb * 4;
            bgR[id] += data[bo]; bgG[id] += data[bo + 1]; bgB[id] += data[bo + 2]; bgN[id]++;
          }
        }
      }
    }
  }

  // Fringe dilation (≤2 rounds): grow the mask into non-background pixels
  // closer to the component's text colour than to its background colour.
  // Never crosses background, mirroring the Python `m &= ~ext` guard.
  for (let round = 0; round < 2; round++) {
    const additions: number[] = [];
    for (let i = 0; i < n; i++) {
      if (mask[i] !== 1) continue;
      const id = compId[i];
      if (id < 0) continue;
      const cx = i % w;
      const cy = (i / w) | 0;
      const fillR = bgN[id] > 0 ? bgR[id] / bgN[id] : 255;
      const fillG = bgN[id] > 0 ? bgG[id] / bgN[id] : 255;
      const fillB = bgN[id] > 0 ? bgB[id] / bgN[id] : 255;
      const txtR = fgN[id] > 0 ? fgR[id] / fgN[id] : 0;
      const txtG = fgN[id] > 0 ? fgG[id] / fgN[id] : 0;
      const txtB = fgN[id] > 0 ? fgB[id] / fgN[id] : 0;
      const neighbors = [
        cx > 0 ? i - 1 : -1,
        cx < w - 1 ? i + 1 : -1,
        cy > 0 ? i - w : -1,
        cy < h - 1 ? i + w : -1,
      ];
      for (const nb of neighbors) {
        if (nb < 0 || mask[nb] === 1 || state[nb] === 1) continue;
        const no = nb * 4;
        const dText =
          Math.abs(data[no] - txtR) + Math.abs(data[no + 1] - txtG) + Math.abs(data[no + 2] - txtB);
        const dFill =
          Math.abs(data[no] - fillR) + Math.abs(data[no + 1] - fillG) + Math.abs(data[no + 2] - fillB);
        if (dText < dFill) additions.push(nb);
      }
    }
    if (additions.length === 0) break;
    for (const a of additions) mask[a] = 1;
  }

  // ---------------------------------------------------------------------
  // Onion-peel diffusion inpaint (TELEA replacement): fill masked pixels
  // layer by layer from the average of their known 4-neighbours.
  // ---------------------------------------------------------------------
  const inpaint = (fillMask: Uint8Array): void => {
    const known = new Uint8Array(n);
    for (let i = 0; i < n; i++) known[i] = fillMask[i] ? 0 : 1;
    let frontier: number[] = [];
    for (let i = 0; i < n; i++) {
      if (fillMask[i] !== 1) continue;
      const cx = i % w;
      const cy = (i / w) | 0;
      if (
        (cx > 0 && known[i - 1] === 1) ||
        (cx < w - 1 && known[i + 1] === 1) ||
        (cy > 0 && known[i - w] === 1) ||
        (cy < h - 1 && known[i + w] === 1)
      ) {
        frontier.push(i);
      }
    }
    const inQueue = new Uint8Array(n);
    for (const f of frontier) inQueue[f] = 1;
    while (frontier.length > 0) {
      const next: number[] = [];
      for (const cur of frontier) {
        const cx = cur % w;
        const cy = (cur / w) | 0;
        let r = 0;
        let g = 0;
        let b = 0;
        let c = 0;
        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx < w - 1 ? cur + 1 : -1,
          cy > 0 ? cur - w : -1,
          cy < h - 1 ? cur + w : -1,
        ];
        for (const nb of neighbors) {
          if (nb < 0 || known[nb] !== 1) continue;
          const no = nb * 4;
          r += data[no]; g += data[no + 1]; b += data[no + 2]; c++;
        }
        if (c === 0) continue;
        const o = cur * 4;
        data[o] = r / c;
        data[o + 1] = g / c;
        data[o + 2] = b / c;
        data[o + 3] = 255;
        known[cur] = 1;
      }
      for (const cur of frontier) {
        if (known[cur] !== 1) continue;
        const cx = cur % w;
        const cy = (cur / w) | 0;
        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx < w - 1 ? cur + 1 : -1,
          cy > 0 ? cur - w : -1,
          cy < h - 1 ? cur + w : -1,
        ];
        for (const nb of neighbors) {
          if (nb >= 0 && known[nb] === 0 && inQueue[nb] === 0) {
            inQueue[nb] = 1;
            next.push(nb);
          }
        }
      }
      frontier = next;
    }
  };

  // 统计取色：掩码此时已是最终形态（含边缘膨胀）。均值比后端的中位数糙，
  // 但边缘膨胀进来的像素本来就"更接近墨色"，均值不会被严重拉偏。
  const stats: EraseStats = {};
  {
    let tr = 0, tg = 0, tb = 0, tn = 0;
    let br = 0, bg2 = 0, bb = 0, bn = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (mask[i] === 1) {
        tr += data[o]; tg += data[o + 1]; tb += data[o + 2]; tn++;
      } else if (bg[i] === 1) {
        br += data[o]; bg2 += data[o + 1]; bb += data[o + 2]; bn++;
      }
    }
    if (tn >= 8) {
      const hex = (r: number, g: number, b: number) =>
        '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
      stats.textColor = hex(tr / tn, tg / tn, tb / tn);
      stats.textRatio = tn / n;
      if (bn > 0) stats.bgColor = hex(br / bn, bg2 / bn, bb / bn);
    }
  }

  // 只量色：统计已算完（掩码最终形态），后面全是"把画面擦干净"的活儿，跳过。
  if (options.measureOnly) return stats;

  inpaint(mask);

  // Residue pass (Python second-round cleanup): non-background pixels within
  // 1px of the filled mask whose luminance still differs strongly from their
  // filled/background surroundings are stroke remnants — fill them too.
  {
    const extra = new Uint8Array(n);
    let extraCount = 0;
    for (let i = 0; i < n; i++) {
      if (mask[i] === 1 || state[i] === 1) continue;
      const cx = i % w;
      const cy = (i / w) | 0;
      const neighbors = [
        cx > 0 ? i - 1 : -1,
        cx < w - 1 ? i + 1 : -1,
        cy > 0 ? i - w : -1,
        cy < h - 1 ? i + w : -1,
      ];
      let nearMask = false;
      let sumLum = 0;
      let cntLum = 0;
      for (const nb of neighbors) {
        if (nb < 0) continue;
        if (mask[nb] === 1) nearMask = true;
        if (mask[nb] === 1 || state[nb] === 1) {
          sumLum += lumAt(nb);
          cntLum++;
        }
      }
      if (!nearMask || cntLum === 0) continue;
      if (Math.abs(lumAt(i) - sumLum / cntLum) > 40) {
        extra[i] = 1;
        extraCount++;
      }
    }
    if (extraCount > 0) inpaint(extra);
  }

  ctx.putImageData(imageData, 0, 0);
  return stats.textColor ? stats : null;
};
