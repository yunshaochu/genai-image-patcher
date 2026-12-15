/**
 * 放大 worker 的主线程客户端：worker 单例、协议编解码、进度、取消。
 *
 * worker **不在模块顶层创建** —— tfjs 加起来 1.5–2 MB，只有用户真的点「放大」时才
 * 拉这个 chunk（`new Worker(new URL(...))` 会被 Vite 拆成独立产物）。
 */
import {
  MAX_OUTPUT_PIXELS,
  UPSCALE_FACTOR,
  type UpscaleErrorKind,
  type UpscaleIn,
  type UpscaleOut,
  type UpscaleStage,
} from './protocol';

export interface UpscaleProgress {
  stage: UpscaleStage;
  /** 已完成的块数（只有 tiling 阶段有意义）。 */
  done: number;
  total: number;
  /** 真实后端名（webgpu / webgl / cpu）—— 阶段消息带回来。 */
  backend?: string;
}

export interface UpscaleResult {
  blob: Blob;
  width: number;
  height: number;
  elapsedMs: number;
  backend: string;
}

/** 带分类的失败：UI 按 `kind` 决定提示文案。 */
export class UpscaleError extends Error {
  readonly kind: UpscaleErrorKind;

  constructor(kind: UpscaleErrorKind, message: string) {
    super(message);
    this.name = 'UpscaleError';
    this.kind = kind;
  }
}

interface ActiveJob {
  jobId: number;
  onProgress: (p: UpscaleProgress) => void;
  resolve: (r: UpscaleResult) => void;
  reject: (e: UpscaleError) => void;
}

let worker: Worker | null = null;
let nextJobId = 1;
let active: ActiveJob | null = null;
let killTimer: ReturnType<typeof setTimeout> | null = null;

const onMessage = (e: MessageEvent<UpscaleOut>): void => {
  const msg = e.data;
  const job = active;
  // 过期任务的消息（取消后 / 重建 worker 前）一律丢掉。
  if (!job || msg.jobId !== job.jobId) return;

  switch (msg.type) {
    case 'stage':
      job.onProgress({ stage: msg.stage, done: 0, total: 0, backend: msg.backend });
      break;
    case 'progress':
      job.onProgress({ stage: 'tiling', done: msg.done, total: msg.total });
      break;
    case 'done':
      active = null;
      clearKillTimer();
      job.resolve({
        blob: msg.blob,
        width: msg.width,
        height: msg.height,
        elapsedMs: msg.elapsedMs,
        backend: msg.backend,
      });
      break;
    case 'error':
      active = null;
      clearKillTimer();
      job.reject(new UpscaleError(msg.kind, msg.message));
      break;
  }
};

/** worker 自己炸了（脚本错误 / 被 terminate）：不能让在等的那一趟永远挂着。 */
const onWorkerError = (e: ErrorEvent): void => {
  const job = active;
  disposeUpscaleWorker();
  if (job) job.reject(new UpscaleError('runtime', e.message || 'worker error'));
};

const ensureWorker = (): Worker => {
  if (!worker) {
    worker = new Worker(new URL('./upscale.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onWorkerError);
  }
  return worker;
};

const clearKillTimer = (): void => {
  if (killTimer) {
    clearTimeout(killTimer);
    killTimer = null;
  }
};

/** 销毁 worker（取消兜底 / 组件卸载）。在等的那一趟按「已取消」收尾。 */
export const disposeUpscaleWorker = (): void => {
  clearKillTimer();
  const job = active;
  active = null;
  if (worker) {
    worker.removeEventListener('message', onMessage);
    worker.removeEventListener('error', onWorkerError);
    worker.terminate();
    worker = null;
  }
  if (job) job.reject(new UpscaleError('cancelled', 'worker disposed'));
};

/**
 * 跑一次放大。同一时间只允许一趟（worker 单例 + 模型单例）。
 *
 * 传 `Blob` 而不是像素数组：worker 内 `createImageBitmap` 解码，主线程零拷贝。
 */
export const runUpscale = (
  blob: Blob,
  opts: { onProgress: (p: UpscaleProgress) => void; signal?: AbortSignal },
): Promise<UpscaleResult> => {
  if (active) return Promise.reject(new UpscaleError('runtime', 'upscale already running'));
  const w = ensureWorker();
  const jobId = nextJobId++;
  return new Promise<UpscaleResult>((resolve, reject) => {
    active = { jobId, onProgress: opts.onProgress, resolve, reject };
    const run: UpscaleIn = { type: 'run', jobId, blob };
    w.postMessage(run);
    opts.signal?.addEventListener('abort', () => {
      if (active?.jobId === jobId) cancelUpscale();
    }, { once: true });
  });
};

/**
 * 取消：先发协作式取消（worker 每块开始前检查，延迟 ≈ 一块），1.5 秒还没回音就
 * 直接 terminate —— 那是唯一能打断卡死的 `model.predict` / 释放 WebGPU 显存的招。
 * 下次运行会重建 worker、重新拉模型（走 HTTP 缓存）。
 */
export const cancelUpscale = (): void => {
  const job = active;
  if (!job || !worker) return;
  const cancel: UpscaleIn = { type: 'cancel', jobId: job.jobId };
  worker.postMessage(cancel);
  clearKillTimer();
  killTimer = setTimeout(() => {
    if (active?.jobId === job.jobId) disposeUpscaleWorker();
  }, 1500);
};

/** 点之前先算一遍预计输出（尺寸 / 内存 / 是否超上限），给 UI 显示。 */
export const estimateUpscale = (width: number, height: number) => {
  const outW = width * UPSCALE_FACTOR;
  const outH = height * UPSCALE_FACTOR;
  const pixels = outW * outH;
  return {
    outW,
    outH,
    /** 输出画布占的内存（RGBA，4 字节/像素），单位 MB。 */
    mb: Math.round((pixels * 4) / 1048576),
    overCap: pixels > MAX_OUTPUT_PIXELS,
  };
};
