/**
 * 主线程 ↔ 放大 worker 的协议与常量。
 *
 * 两边都只 `import type` 这里的消息类型（编译期擦除，不产生额外 chunk）；常量在
 * worker 里用到、在主线程用来做「点之前先算一遍预计输出」的守卫。
 *
 * 参数固定（与来源实现 `ComicReadScript/src/worker/ImageUpscale` 一致）：
 * 2× 放大、128×128 分块、最小重叠 12px —— 重叠是为了让分块接缝落在模型看不见的地方。
 */

/** 放大倍数（RealCUGAN 2x-conservative-128 只有这一档）。 */
export const UPSCALE_FACTOR = 2;
/** 送进模型的方块边长（模型输入固定 [1,128,128,3]）。 */
export const TILE = 128;
/** 相邻两块至少重叠多少像素。 */
export const MIN_LAP = 12;

/**
 * 输出像素上限：超过直接拒绝，不分配画布。
 *
 * 输出是一整张 RGBA 画布（4 字节/像素），48 MP ≈ 192 MB，再叠上 WebGPU 侧的中间
 * 张量就很容易把标签页撑爆。2048×2048 → 4096² = 16.7 MP 正常放行；3000×4300 这种
 * 扫描件级别的大图会被拒绝，让用户先裁剪 / 缩小。
 */
export const MAX_OUTPUT_PIXELS = 48e6;

/** worker 干到哪一步了（UI 据此显示文案，避免「看起来卡死」）。 */
export type UpscaleStage = 'decoded' | 'model' | 'tiling' | 'encoding';

export type UpscaleErrorKind =
  /** 模型文件拉不到 / 解析失败。 */
  | 'model'
  /** 输出超过 MAX_OUTPUT_PIXELS。 */
  | 'too-large'
  /** 图片带透明通道（RealCUGAN 走 3 通道，透明会被烤成黑/白）。 */
  | 'alpha'
  /** 运行期内存 / 显存不足。 */
  | 'oom'
  /** 其它运行时错误（含 WebGPU device lost）。 */
  | 'runtime'
  /** 用户点了取消 / 切图 / 卸载。 */
  | 'cancelled';

/** 主线程 → worker。 */
export type UpscaleIn =
  | { type: 'run'; jobId: number; blob: Blob }
  | { type: 'cancel'; jobId: number };

/** worker → 主线程。 */
export type UpscaleOut =
  | { type: 'stage'; jobId: number; stage: UpscaleStage; backend?: string; width?: number; height?: number }
  | { type: 'progress'; jobId: number; done: number; total: number }
  | {
    type: 'done';
    jobId: number;
    blob: Blob;
    width: number;
    height: number;
    elapsedMs: number;
    backend: string;
  }
  | { type: 'error'; jobId: number; kind: UpscaleErrorKind; message: string };
