/**
 * 无损放大 worker —— RealCUGAN 2x-conservative-128（TensorFlow.js + WebGPU）。
 *
 * 移植自 ComicReadScript 的 `src/worker/ImageUpscale/*`（它又抄自 xororz/web-realesrgan），
 * 与来源的三处差异都是修 bug / 省内存，不是改算法：
 *
 *  1. **小图 bug**：来源 `input.padToTileSize(128)` 之后仍按**原始**尺寸算网格、分配输出，
 *     任一维 < 128 会越界 / 错位。这里补齐后统一用补齐尺寸，最后裁回 `w*2 × h*2`。
 *  2. **去掉整图中间缓冲**：来源先写满一整张 RGBA 再整体拷进 canvas（峰值 2 份）。这里
 *     每块把去重叠后的子块直接 `putImageData` 进输出画布（峰值 = 1 份输出 + 一块）。
 *  3. **后端如实上报**：`tf.setBackend('webgpu')` 失败是**返回 false 而不是抛**，来源只
 *     try/catch，等于永远以为成功；这里读 `tf.getBackend()` 把真实后端名回传。
 *
 * 模型直接按静态 URL 加载（`public/realcugan/...`），不需要来源那套覆盖
 * `env().platform.fetch` 的 hack；`toPixels` 也没用（它在 worker 里会去找 `document`），
 * 改成直接读张量数据再填 RGBA。
 */
import * as tf from '@tensorflow/tfjs';
import { webgpu_util } from '@tensorflow/tfjs-backend-webgpu';
import {
  MAX_OUTPUT_PIXELS,
  MIN_LAP,
  TILE,
  UPSCALE_FACTOR,
  type UpscaleErrorKind,
  type UpscaleIn,
  type UpscaleOut,
} from './protocol';

// 项目里没有任何地方引用 `vite/client`（tsconfig 的 types 只有 node），`import.meta.env`
// 因此没有类型。这里补一个最小声明 —— 不为它把 vite/client 的全局类型引进整个编译单元。
declare global {
  interface ImportMeta {
    readonly env: { readonly BASE_URL: string };
  }
}

// 引用一下，避免被 bundler tree-shake 掉 —— WebGPU 后端靠这个包的副作用注册。
void webgpu_util;

// tsconfig 的 lib 只有 DOM（没有 WebWorker，加了会和 DOM 全局打架），所以这里局部断言。
const scope = self as unknown as {
  postMessage(message: UpscaleOut): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<UpscaleIn>) => void): void;
};

const post = (message: UpscaleOut): void => scope.postMessage(message);

const errorText = (err: unknown): string => {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
};

const classifyError = (err: unknown): UpscaleErrorKind => {
  const text = errorText(err);
  if (/out of memory|failed to allocate|allocation failed|RangeError/i.test(text)) return 'oom';
  return 'runtime';
};

// ── 模型 ──────────────────────────────────────────────────────────────────

const MODEL_URL = `${import.meta.env.BASE_URL}realcugan/2x-conservative-128/model.json`;

let modelPromise: Promise<tf.GraphModel> | undefined;

/** 单例：模型只加载一次（2.5 MB，之后常驻）。失败不缓存，下一次运行还能重试。 */
const loadModel = (): Promise<tf.GraphModel> => {
  if (!modelPromise) {
    modelPromise = (async () => {
      // tfjs 找全局对象的顺序是 window → global → process → self（getGlobalNamespace）。
      // Vite 的 dev 客户端会把 `process.env.*` 这些 define 真的挂到全局上（见
      // node_modules/vite/dist/client/env.mjs），worker 里于是凭空多出一个 `process`
      // 垫片 —— tfjs 就会拿它当全局：上面没有 atob / fetch，converter 解 op 属性里的
      // base64 时直接报「Missing built-in atob()」。生产构建不注入这个垫片，这里只是
      // 把 dev 下的错误选择拨回 worker 真正的全局对象 self。
      const tfEnv = tf.env();
      if (tfEnv.global !== self) tfEnv.global = self;

      // WebGPU 优先。失败时继续用默认后端（WebGL / CPU，慢但能跑），真实后端名在
      // 加载完用 getBackend() 读 —— setBackend 失败只是返回 false，不抛。
      await tf.setBackend('webgpu').catch(() => false);
      await tf.ready();
      return tf.loadGraphModel(MODEL_URL);
    })();
    modelPromise.catch(() => { modelPromise = undefined; });
  }
  return modelPromise;
};

// ── 像素 ⇄ 张量 ───────────────────────────────────────────────────────────

/** RGBA 像素（128×128）→ 模型输入 `[1,128,128,3]`，0~1 浮点，丢掉 alpha。 */
const img2tensor = (pixels: Uint8ClampedArray): tf.Tensor => {
  const img = new ImageData(pixels, TILE, TILE);
  return tf.browser.fromPixels(img).div(255).toFloat().expandDims();
};

/** 模型输出 `[1,256,256,3]` → RGBA 像素（alpha 恒 255）。 */
const tensor2rgba = async (tensor: tf.Tensor): Promise<Uint8ClampedArray> => {
  const [, height, width] = tensor.shape;
  const clipped = tf.tidy(() =>
    tensor.reshape([height, width, 3]).mul(255).cast('int32').clipByValue(0, 255),
  );
  tensor.dispose();
  const raw = (await clipped.data()) as Int32Array;
  clipped.dispose();
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i];
    rgba[j + 1] = raw[i + 1];
    rgba[j + 2] = raw[i + 2];
    rgba[j + 3] = 255;
  }
  return rgba;
};

// ── 分块几何 ──────────────────────────────────────────────────────────────

/**
 * 一条轴上的分块方案：块数、每块起点、以及每块左右（上下）要裁掉多少重叠。
 *
 * 目标：相邻两块至少重叠 MIN_LAP 像素（接缝落在模型看不见的地方），同时块数尽量少。
 * 公式与来源一致。
 */
const tileGrid = (size: number) => {
  let num = 1;
  for (; (TILE * num - size) / (num - 1) < MIN_LAP; num++);
  const totalLap = TILE * num - size;
  const baseLap = Math.floor(totalLap / (num - 1));
  const extraLap = totalLap - baseLap * (num - 1);
  const locs: number[] = [0];
  for (let i = 1; i < num; i++) {
    locs[i] = locs[i - 1] + TILE - baseLap - (i <= extraLap ? 1 : 0);
  }
  const padStart: number[] = new Array(num).fill(0);
  const padEnd: number[] = new Array(num).fill(0);
  for (let i = 1; i < num; i++) {
    padStart[i] = Math.floor((locs[i - 1] + TILE - locs[i]) / 2);
  }
  for (let i = 0; i < num - 1; i++) {
    padEnd[i] = locs[i] + TILE - locs[i + 1] - padStart[i + 1];
  }
  return { num, locs, padStart, padEnd };
};

/** 把 RGBA 图补齐到每边 ≥ TILE（越界处复制最后一列 / 最后一行）。 */
const padToTile = (pixels: Uint8ClampedArray, width: number, height: number) => {
  const w = Math.max(width, TILE);
  const h = Math.max(height, TILE);
  if (w === width && h === height) return { pixels, width: w, height: h };
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcY = Math.min(y, height - 1);
    for (let x = 0; x < w; x++) {
      const srcX = Math.min(x, width - 1);
      const s = (srcY * width + srcX) * 4;
      const d = (y * w + x) * 4;
      out[d] = pixels[s];
      out[d + 1] = pixels[s + 1];
      out[d + 2] = pixels[s + 2];
      out[d + 3] = pixels[s + 3];
    }
  }
  return { pixels: out, width: w, height: h };
};

/** 从整页里抠出 `(x1,y1)` 起的 128×128 一块。 */
const cropTile = (pixels: Uint8ClampedArray, stride: number, x1: number, y1: number): Uint8ClampedArray => {
  const tile = new Uint8ClampedArray(TILE * TILE * 4);
  for (let row = 0; row < TILE; row++) {
    const src = ((y1 + row) * stride + x1) * 4;
    tile.set(pixels.subarray(src, src + TILE * 4), row * TILE * 4);
  }
  return tile;
};

// ── 主流程 ────────────────────────────────────────────────────────────────

/** 被取消的任务 id（协作式：每块开始前检查一次，延迟 ≈ 一块）。 */
let cancelledJobId: number | null = null;

const run = async (jobId: number, blob: Blob): Promise<void> => {
  const startedAt = Date.now();
  const isCancelled = (): boolean => cancelledJobId === jobId;
  const fail = (kind: UpscaleErrorKind, message: string): void => {
    post({ type: 'error', jobId, kind, message });
  };

  // 1. 解码：主线程只传 Blob，worker 内 createImageBitmap 解码，主线程零像素拷贝。
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;
  const decodeCanvas = new OffscreenCanvas(width, height);
  const decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true });
  if (!decodeCtx) {
    bitmap.close();
    return fail('runtime', 'no 2d context');
  }
  decodeCtx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const source = decodeCtx.getImageData(0, 0, width, height).data;
  post({ type: 'stage', jobId, stage: 'decoded', width, height });

  // 2. 守卫：太大直接拒绝（不分配画布）；带透明通道也拒绝（3 通道模型会把透明烤成黑/白）。
  const outW = width * UPSCALE_FACTOR;
  const outH = height * UPSCALE_FACTOR;
  if (outW * outH > MAX_OUTPUT_PIXELS) return fail('too-large', `${outW}x${outH}`);
  for (let i = 3; i < source.length; i += 4) {
    if (source[i] < 255) return fail('alpha', 'image has transparent pixels');
  }
  if (isCancelled()) return fail('cancelled', '');

  // 3. 模型（首次要拉 2.5 MB，之后常驻）。
  post({ type: 'stage', jobId, stage: 'model' });
  let model: tf.GraphModel;
  try {
    model = await loadModel();
  } catch (err) {
    return fail('model', errorText(err));
  }
  const backend = tf.getBackend();
  post({ type: 'stage', jobId, stage: 'model', backend });
  if (isCancelled()) return fail('cancelled', '');

  // 4. 分块超分：每块去重叠后直接写进输出画布。
  const padded = padToTile(source, width, height);
  const gridX = tileGrid(padded.width);
  const gridY = tileGrid(padded.height);
  const total = gridX.num * gridY.num;
  const out = new OffscreenCanvas(padded.width * UPSCALE_FACTOR, padded.height * UPSCALE_FACTOR);
  const outCtx = out.getContext('2d');
  if (!outCtx) return fail('runtime', 'no 2d context');
  post({ type: 'stage', jobId, stage: 'tiling', backend });

  const scaledSize = TILE * UPSCALE_FACTOR;
  let done = 0;
  for (let i = 0; i < gridX.num; i++) {
    for (let j = 0; j < gridY.num; j++) {
      if (isCancelled()) return fail('cancelled', '');
      const tile = cropTile(padded.pixels, padded.width, gridX.locs[i], gridY.locs[j]);
      const scaled = tf.tidy(() => model.predict(img2tensor(tile)) as tf.Tensor);
      const scaledPixels = await tensor2rgba(scaled);

      // 只取这一块「独占」的部分（裁掉四周重叠），接缝就落在被裁掉的重叠区里。
      const sx = gridX.padStart[i] * UPSCALE_FACTOR;
      const sy = gridY.padStart[j] * UPSCALE_FACTOR;
      const sw = scaledSize - (gridX.padStart[i] + gridX.padEnd[i]) * UPSCALE_FACTOR;
      const sh = scaledSize - (gridY.padStart[j] + gridY.padEnd[j]) * UPSCALE_FACTOR;
      const sub = new Uint8ClampedArray(sw * sh * 4);
      for (let row = 0; row < sh; row++) {
        const srcStart = ((sy + row) * scaledSize + sx) * 4;
        sub.set(scaledPixels.subarray(srcStart, srcStart + sw * 4), row * sw * 4);
      }
      outCtx.putImageData(
        new ImageData(sub, sw, sh),
        (gridX.locs[i] + gridX.padStart[i]) * UPSCALE_FACTOR,
        (gridY.locs[j] + gridY.padStart[j]) * UPSCALE_FACTOR,
      );
      done++;
      post({ type: 'progress', jobId, done, total });
    }
  }

  // 5. 裁掉补边（只有小于一块的小图才需要）+ 编码 PNG（4096² 要 1–3 秒，别让 UI 以为卡死）。
  post({ type: 'stage', jobId, stage: 'encoding', backend });
  let finalCanvas = out;
  if (padded.width !== width || padded.height !== height) {
    finalCanvas = new OffscreenCanvas(outW, outH);
    const finalCtx = finalCanvas.getContext('2d');
    if (!finalCtx) return fail('runtime', 'no 2d context');
    finalCtx.drawImage(out, 0, 0);
  }
  const resultBlob = await finalCanvas.convertToBlob({ type: 'image/png' });
  if (isCancelled()) return fail('cancelled', '');

  post({
    type: 'done',
    jobId,
    blob: resultBlob,
    width: outW,
    height: outH,
    elapsedMs: Date.now() - startedAt,
    backend,
  });
};

scope.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    cancelledJobId = msg.jobId;
    return;
  }
  cancelledJobId = null;
  void run(msg.jobId, msg.blob).catch((err) => {
    post({ type: 'error', jobId: msg.jobId, kind: classifyError(err), message: errorText(err) });
  });
});
