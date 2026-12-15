/**
 * 「无损放大当前图片」的状态机：跑一次放大 → 单槽结果（blob URL）→ 下载 / 应用为原图。
 *
 * 刻意做成**单槽**（只记当前图片的这一次结果，不做 per-image 缓存）：结果随时可以重跑，
 * 缓存只会多占一份 2× 大图的内存。切换图片 / 卸载时取消在跑的任务并 revoke 旧 URL。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { baseImageUrl, type UploadedImage } from '../types';
import {
  cancelUpscale,
  disposeUpscaleWorker,
  runUpscale,
  UpscaleError,
  type UpscaleProgress,
} from '../services/upscale/upscaleClient';
import type { UpscaleErrorKind, UpscaleStage } from '../services/upscale/protocol';

export interface UpscaleResultState {
  imageId: string;
  url: string;
  width: number;
  height: number;
  elapsedMs: number;
  backend: string;
}

export type UpscaleStatus = 'idle' | 'running' | 'done' | 'error';

interface UseImageUpscaleParams {
  image?: UploadedImage;
  /** 应用为原图：URL 所有权转给图片（调用方接管，**不要**再 revoke）。 */
  onApply: (imageId: string, url: string, size: { width: number; height: number }) => void;
  /** 失败回调（`detail` 是底层原因，文案由调用方按 kind 翻）。 */
  onError: (kind: UpscaleErrorKind, detail: string) => void;
}

export const useImageUpscale = ({ image, onApply, onError }: UseImageUpscaleParams) => {
  const [status, setStatus] = useState<UpscaleStatus>('idle');
  const [stage, setStage] = useState<UpscaleStage | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [backend, setBackend] = useState('');
  const [result, setResultState] = useState<UpscaleResultState | null>(null);
  /** 结果同时放一份 ref：清理函数（切图 / 卸载）要拿最新值，不能靠闭包里的旧 state。 */
  const resultRef = useRef<UpscaleResultState | null>(null);
  /** 这一趟的取消闸门：abort 之后所有回调都不再改状态（由取消方负责收尾）。 */
  const runRef = useRef<AbortController | null>(null);
  const imageId = image?.id;

  const setResult = useCallback((next: UpscaleResultState | null) => {
    resultRef.current = next;
    setResultState(next);
  }, []);

  const dropResult = useCallback((revoke: boolean) => {
    const cur = resultRef.current;
    if (cur && revoke) URL.revokeObjectURL(cur.url);
    setResult(null);
  }, [setResult]);

  const cancel = useCallback(() => {
    runRef.current?.abort();
    runRef.current = null;
    cancelUpscale();
    setStatus('idle');
    setStage(null);
  }, []);

  // 切图：取消在跑的那一趟 + 丢掉上一张的结果。
  useEffect(() => {
    cancel();
    dropResult(true);
    setProgress({ done: 0, total: 0 });
    setBackend('');
  }, [imageId, cancel, dropResult]);

  // 卸载：连 worker 一起销毁（tfjs + WebGPU 显存不留给下一个页面）。
  useEffect(() => () => {
    runRef.current?.abort();
    runRef.current = null;
    disposeUpscaleWorker();
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
  }, []);

  const start = useCallback(async () => {
    if (!image || runRef.current) return;
    dropResult(true);
    const ctrl = new AbortController();
    runRef.current = ctrl;
    setStatus('running');
    setStage(null);
    setProgress({ done: 0, total: 0 });
    setBackend('');
    try {
      // 输入走 baseImageUrl：未「应用为原图」时是全分辨率原图，应用后是当前底图。
      const blob = await (await fetch(baseImageUrl(image))).blob();
      if (ctrl.signal.aborted) return;
      const res = await runUpscale(blob, {
        signal: ctrl.signal,
        onProgress: (p: UpscaleProgress) => {
          if (runRef.current !== ctrl) return;
          setStage(p.stage);
          setProgress({ done: p.done, total: p.total });
          if (p.backend) setBackend(p.backend);
        },
      });
      if (runRef.current !== ctrl) return;
      setResult({
        imageId: image.id,
        url: URL.createObjectURL(res.blob),
        width: res.width,
        height: res.height,
        elapsedMs: res.elapsedMs,
        backend: res.backend,
      });
      setBackend(res.backend);
      setStatus('done');
    } catch (err) {
      // 已被取消 / 切图：状态由取消方负责，这里一个字都不动。
      if (runRef.current !== ctrl) return;
      const kind: UpscaleErrorKind = err instanceof UpscaleError ? err.kind : 'runtime';
      const detail = err instanceof Error ? err.message : String(err);
      if (kind === 'cancelled') {
        setStatus('idle');
        return;
      }
      setStatus('error');
      onError(kind, detail);
    } finally {
      if (runRef.current === ctrl) runRef.current = null;
    }
  }, [image, dropResult, setResult, onError]);

  const download = useCallback(() => {
    const cur = resultRef.current;
    if (!cur) return;
    const base = image?.file?.name?.replace(/\.[^.]+$/, '') || 'image';
    const a = document.createElement('a');
    a.href = cur.url;
    a.download = `${base}_2x.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [image]);

  const apply = useCallback(() => {
    const cur = resultRef.current;
    if (!cur) return;
    onApply(cur.imageId, cur.url, { width: cur.width, height: cur.height });
    // URL 所有权转给图片了：清槽但**不** revoke（否则会把图片本身 revoke 掉）。
    setResult(null);
    setStatus('idle');
  }, [onApply, setResult]);

  return {
    status,
    stage,
    progress,
    backend,
    result,
    start,
    cancel,
    download,
    apply,
  };
};
