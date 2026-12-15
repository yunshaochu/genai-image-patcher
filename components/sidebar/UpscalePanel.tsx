import React, { useCallback } from 'react';
import { type AppConfig, type UploadedImage } from '../../types';
import { t } from '../../services/translations';
import { estimateUpscale } from '../../services/upscale/upscaleClient';
import type { UpscaleErrorKind } from '../../services/upscale/protocol';
import { useImageUpscale } from '../../hooks/useImageUpscale';
import { HelpTip } from './HelpTip';

interface UpscalePanelProps {
  config: AppConfig;
  image?: UploadedImage;
  /** 应用为原图：把 2× 结果变成当前底图（可撤销）。 */
  onApply: (imageId: string, url: string, size: { width: number; height: number }) => void;
  /** 失败提示：统一走 App 的红色 toast。 */
  onError: (msg: string) => void;
}

/**
 * 「无损放大」独立块（RealCUGAN 2×，浏览器 Web Worker + WebGPU）。
 *
 * 刻意不放在 `MangaToolsPanel` 里：那一块被「漫画模块」开关 + 默认折叠的 Section 挡着，
 * 而且 Section 折叠会卸载 children —— 结果 URL 和正在跑的 worker 都会跟着没。
 */
const UpscalePanelInner: React.FC<UpscalePanelProps> = ({ config, image, onApply, onError }) => {
  const lang = config.language;

  const handleError = useCallback((kind: UpscaleErrorKind, detail: string) => {
    switch (kind) {
      case 'model': onError(t(lang, 'upscaleErrModel', { detail })); break;
      case 'too-large': onError(t(lang, 'upscaleErrTooLarge')); break;
      case 'alpha': onError(t(lang, 'upscaleErrAlpha')); break;
      case 'oom': onError(t(lang, 'upscaleErrOom')); break;
      default: onError(t(lang, 'upscaleErrRuntime', { detail }));
    }
  }, [lang, onError]);

  const { status, stage, progress, backend, result, start, cancel, download, apply } =
    useImageUpscale({ image, onApply, onError: handleError });

  const estimate = image ? estimateUpscale(image.originalWidth, image.originalHeight) : null;
  const running = status === 'running';
  const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  const stageText = (): string => {
    switch (stage) {
      case 'decoded': return t(lang, 'upscaleStageDecoded');
      case 'model': return t(lang, 'upscaleStageModel');
      case 'tiling': return progress.total > 0
        ? t(lang, 'upscaleStageTiling', { done: progress.done, total: progress.total })
        : t(lang, 'upscaleStageStarting');
      case 'encoding': return t(lang, 'upscaleStageEncoding');
      default: return t(lang, 'upscaleStageStarting');
    }
  };

  return (
    <div className="pt-2 border-t border-skin-border/50">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-[10px] uppercase font-bold text-skin-muted">{t(lang, 'upscaleTitle')}</span>
        <HelpTip text={t(lang, 'upscaleTitleDesc')} />
      </div>

      {estimate && (
        <p className={`text-[9px] mb-1.5 leading-tight ${estimate.overCap ? 'text-rose-500' : 'text-skin-muted'}`}>
          {t(lang, 'upscaleEstimate', { w: estimate.outW, h: estimate.outH, mb: estimate.mb })}
        </p>
      )}

      {running ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <svg className="animate-spin w-3 h-3 text-skin-primary shrink-0" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
            <span className="text-[10px] text-skin-text truncate">{stageText()}</span>
            {backend && <span className="ml-auto text-[9px] uppercase text-skin-muted shrink-0">{backend}</span>}
          </div>
          <div className="h-1 rounded-full bg-skin-fill overflow-hidden">
            <div
              className={`h-full rounded-full bg-skin-primary transition-all duration-300 ${progress.total > 0 ? '' : 'w-2/3 animate-progress-indeterminate'}`}
              style={progress.total > 0 ? { width: `${percent}%` } : undefined}
            />
          </div>
          <button
            onClick={cancel}
            className="w-full py-1 text-[10px] font-bold rounded border border-rose-300 text-rose-500 hover:bg-rose-500/10 transition-colors"
          >
            {t(lang, 'upscaleCancel')}
          </button>
        </div>
      ) : (
        <button
          onClick={start}
          disabled={!image || !!estimate?.overCap}
          className="w-full py-1.5 text-xs font-bold bg-skin-primary text-white rounded-md shadow-sm transition-all active:scale-95 flex items-center justify-center gap-1.5 hover:bg-opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4"></path></svg>
          {t(lang, 'upscaleStart')}
        </button>
      )}

      {result && status === 'done' && (
        <div className="mt-2 space-y-1.5">
          <p className="text-[9px] text-skin-muted leading-tight">
            {t(lang, 'upscaleDoneInfo', { w: result.width, h: result.height, ms: result.elapsedMs, backend: result.backend })}
          </p>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              onClick={apply}
              title={t(lang, 'upscaleApplyTip')}
              className="h-7 rounded-lg border border-skin-border bg-skin-fill/40 hover:bg-skin-fill hover:border-skin-primary/50 hover:text-skin-primary text-skin-muted text-[10px] font-medium transition-colors flex items-center justify-center gap-1 px-2"
            >
              <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7"></path></svg>
              <span className="truncate">{t(lang, 'upscaleApply')}</span>
            </button>
            <button
              onClick={download}
              className="h-7 rounded-lg border border-skin-border bg-skin-fill/40 hover:bg-skin-fill hover:border-skin-primary/50 hover:text-skin-primary text-skin-muted text-[10px] font-medium transition-colors flex items-center justify-center gap-1 px-2"
            >
              <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path></svg>
              <span className="truncate">{t(lang, 'upscaleDownload')}</span>
            </button>
          </div>
          <p className="text-[9px] text-skin-muted italic leading-tight">{t(lang, 'upscaleApplyTip')}</p>
        </div>
      )}

      {backend && backend !== 'webgpu' && !running && (
        <p className="text-[9px] text-amber-600 dark:text-amber-400 mt-1.5 leading-tight">
          {t(lang, 'upscaleBackendTip', { backend })}
        </p>
      )}
    </div>
  );
};

/** Memoized：与 MangaToolsPanel 同理 —— 侧栏不该跟着编辑器的每次按键重渲染。 */
export const UpscalePanel = React.memo(UpscalePanelInner);
