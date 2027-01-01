import React, { useState } from 'react';
import { AppConfig, DETECTION_CONFIDENCE_FLOOR, FLUX_CANVAS_TIERS } from '../../types';
import { t } from '../../services/translations';
import { HelpTip } from './HelpTip';

interface MangaToolsPanelProps {
    config: AppConfig;
    onChange: (key: keyof AppConfig, value: any) => void;
    onAutoDetect: (scope: 'current' | 'all') => void;
    isDetecting: boolean;
    /** Whether an image is selected — a boolean (not the image object) so the
     *  memo below survives the per-keystroke image replacement. */
    hasCurrentImage: boolean;
    detectScope: 'current' | 'all';
    setDetectScope: (scope: 'current' | 'all') => void;
    /** 当前图片的「置信度过滤」覆盖值（0-100）。undefined = 跟随全局。 */
    currentConfidenceThreshold?: number;
    /** 当前图片 id（用于提交覆盖；字符串，保持 memo 稳定）。 */
    currentImageId?: string;
    /** 设置 / 清除（传 undefined）某张图片的置信度覆盖。 */
    onChangeCurrentConfidence?: (imageId: string, value: number | undefined) => void;
}

const MangaToolsPanelInner: React.FC<MangaToolsPanelProps> = ({
    config,
    onChange,
    onAutoDetect,
    isDetecting,
    hasCurrentImage,
    detectScope,
    setDetectScope,
    currentConfidenceThreshold,
    currentImageId,
    onChangeCurrentConfidence
}) => {
    const lang = config.language;
    const [showDetectTuning, setShowDetectTuning] = useState(false);
    /** 擦除引擎的「高级设置」折叠（无 CUDA 仍用 CPU / 只擦框内），默认收起。 */
    const [eraseAdvOpen, setEraseAdvOpen] = useState(false);
    const showDetection = config.enableBubbleDetection;
    const showEditor = config.enableManualEditor;
    /** FLUX / 混合才有画布档位与整页擦除；LaMa 没有这些选项。 */
    const fluxFamily = config.eraseEngine === 'flux' || config.eraseEngine === 'hybrid';

    return (
        <>
            {showDetection ? (
                <>
                    {/* Compact scope switch + detect trigger */}
                    <div className="flex items-stretch gap-1.5 mb-2">
                        <div className="flex bg-skin-fill p-0.5 rounded-md border border-skin-border">
                            <button
                                onClick={() => setDetectScope('current')}
                                className={`px-2 text-[10px] rounded transition-all ${detectScope === 'current' ? 'bg-skin-surface shadow-sm text-skin-primary font-bold' : 'text-skin-muted hover:text-skin-text'}`}
                            >
                                {t(lang, 'detectScopeCurrent')}
                            </button>
                            <button
                                onClick={() => setDetectScope('all')}
                                className={`px-2 text-[10px] rounded transition-all ${detectScope === 'all' ? 'bg-skin-surface shadow-sm text-skin-primary font-bold' : 'text-skin-muted hover:text-skin-text'}`}
                            >
                                {t(lang, 'detectScopeAll')}
                            </button>
                        </div>
                        <button
                            onClick={() => onAutoDetect(detectScope)}
                            disabled={isDetecting || (detectScope === 'current' && !hasCurrentImage)}
                            className="flex-1 py-1.5 text-xs font-bold bg-skin-primary text-white rounded-md shadow-sm transition-all active:scale-95 flex items-center justify-center gap-1.5 hover:bg-opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {isDetecting ? (
                                <>
                                    <svg className="animate-spin w-3.5 h-3.5" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
                                    {t(lang, 'detecting')}
                                </>
                            ) : (
                                <>
                                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
                                    {t(lang, 'detectBtn')}
                                </>
                            )}
                        </button>
                    </div>

                    {/* 「翻译前自动补检测」：管的是页级翻译按钮的行为（见 AppConfig
                        .translateAutoDetectBubbles），不是检测参数，所以放在按钮
                        下方、折叠的高级参数之外 —— 随时能看到它开着没有。 */}
                    <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                            <span className="truncate">{t(lang, 'translateAutoDetectBubbles')}</span>
                            <HelpTip text={t(lang, 'translateAutoDetectBubblesDesc')} />
                        </span>
                        <label className="relative inline-flex items-center cursor-pointer shrink-0">
                            <input
                                type="checkbox"
                                className="sr-only peer"
                                checked={!!config.translateAutoDetectBubbles}
                                onChange={(e) => onChange('translateAutoDetectBubbles', e.target.checked)}
                            />
                            <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                        </label>
                    </div>

                    <button
                        onClick={() => setShowDetectTuning(!showDetectTuning)}
                        className="w-full text-[10px] text-skin-muted flex items-center justify-center gap-1 hover:text-skin-text mb-1.5"
                    >
                        {showDetectTuning ? '▼' : '▶'} {t(lang, 'detectAdvanced')}
                    </button>

                    {showDetectTuning && (
                        <div className="bg-skin-fill/30 p-2 rounded-lg border border-skin-border space-y-3 animate-in fade-in slide-in-from-top-1 mb-1.5">
                            <div>
                                <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                    <span>{t(lang, 'detectInflation')}</span>
                                    <span className="font-mono text-skin-primary">{config.detectionInflationPercent > 0 ? '+' : ''}{config.detectionInflationPercent}%</span>
                                </div>
                                <input
                                    type="range" min="-20" max="100" step="5"
                                    value={config.detectionInflationPercent}
                                    onChange={(e) => onChange('detectionInflationPercent', Number(e.target.value))}
                                    className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                />
                            </div>

                            <div className="grid grid-cols-2 gap-2">
                                <div>
                                    <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                        <span>Offset X</span>
                                        <span className="font-mono text-skin-primary">{config.detectionOffsetXPercent}%</span>
                                    </div>
                                    <input
                                        type="range" min="-50" max="50" step="5"
                                        value={config.detectionOffsetXPercent}
                                        onChange={(e) => onChange('detectionOffsetXPercent', Number(e.target.value))}
                                        className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                    />
                                </div>
                                <div>
                                    <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                        <span>Offset Y</span>
                                        <span className="font-mono text-skin-primary">{config.detectionOffsetYPercent}%</span>
                                    </div>
                                    <input
                                        type="range" min="-50" max="50" step="5"
                                        value={config.detectionOffsetYPercent}
                                        onChange={(e) => onChange('detectionOffsetYPercent', Number(e.target.value))}
                                        className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                    />
                                </div>
                            </div>

                            {/* 置信度过滤：检测永远按下限取框，这里只决定「显示 / 参与
                                处理」的阈值。全局 = 全部图片；当前图片可独立覆盖。 */}
                            <div>
                                <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                    <span className="flex items-center gap-1">
                                        {t(lang, 'detectConfidence')}
                                        <HelpTip text={t(lang, 'detectConfidenceDesc')} />
                                    </span>
                                    <span className="font-mono text-skin-primary">{(config.detectionConfidenceThreshold / 100).toFixed(2)}</span>
                                </div>
                                <input
                                    type="range" min={DETECTION_CONFIDENCE_FLOOR} max="90" step="5"
                                    value={config.detectionConfidenceThreshold}
                                    onChange={(e) => onChange('detectionConfidenceThreshold', Number(e.target.value))}
                                    className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                />

                                {hasCurrentImage && currentImageId && onChangeCurrentConfidence && (
                                    <div className="mt-2 pt-2 border-t border-skin-border/40">
                                        {currentConfidenceThreshold === undefined ? (
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[10px] text-skin-muted">
                                                    {t(lang, 'detectConfidenceFollowsGlobal', { value: (config.detectionConfidenceThreshold / 100).toFixed(2) })}
                                                </span>
                                                <button
                                                    onClick={() => onChangeCurrentConfidence(currentImageId, config.detectionConfidenceThreshold)}
                                                    className="shrink-0 text-[10px] px-2 py-0.5 rounded border border-skin-border text-skin-text hover:border-skin-primary hover:text-skin-primary transition-colors"
                                                >
                                                    {t(lang, 'detectConfidenceOverride')}
                                                </button>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                                    <span>{t(lang, 'detectConfidenceCurrent')}</span>
                                                    <span className="font-mono text-skin-primary">{(currentConfidenceThreshold / 100).toFixed(2)}</span>
                                                </div>
                                                <input
                                                    type="range" min={DETECTION_CONFIDENCE_FLOOR} max="90" step="5"
                                                    value={currentConfidenceThreshold}
                                                    onChange={(e) => onChangeCurrentConfidence(currentImageId, Number(e.target.value))}
                                                    className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                                />
                                                <button
                                                    onClick={() => onChangeCurrentConfidence(currentImageId, undefined)}
                                                    className="mt-1.5 text-[10px] text-skin-muted hover:text-skin-text underline"
                                                >
                                                    {t(lang, 'detectConfidenceReset')}
                                                </button>
                                            </>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* 跳过策略：管的是「哪些页要跑检测」，不是检测参数，
                                所以和上面三个滑杆用一条分隔线隔开。 */}
                            <div className="pt-2 border-t border-skin-border/40">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                                        <span className="truncate">{t(lang, 'detectSkipManualOnlyPages')}</span>
                                        <HelpTip text={t(lang, 'detectSkipManualOnlyPagesDesc')} />
                                    </span>
                                    <label className="relative inline-flex items-center cursor-pointer shrink-0">
                                        <input
                                            type="checkbox"
                                            className="sr-only peer"
                                            checked={!!config.detectionSkipManualOnlyPages}
                                            onChange={(e) => onChange('detectionSkipManualOnlyPages', e.target.checked)}
                                        />
                                        <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                                    </label>
                                </div>
                            </div>

                            {/* 文字掩码精准擦除：开关的是后端的 comic-text-detector
                                分割模型（开了才会加载），影响检测耗时与擦除精度。 */}
                            <div className="pt-2 border-t border-skin-border/40">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                                        <span className="truncate">{t(lang, 'detectTextMask')}</span>
                                        <HelpTip text={t(lang, 'detectTextMaskDesc')} />
                                    </span>
                                    <label className="relative inline-flex items-center cursor-pointer shrink-0">
                                        <input
                                            type="checkbox"
                                            className="sr-only peer"
                                            checked={!!config.detectionTextMask}
                                            onChange={(e) => onChange('detectionTextMask', e.target.checked)}
                                        />
                                        <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                                    </label>
                                </div>
                            </div>
                        </div>
                    )}
                </>
            ) : (
                <div className="text-xs text-skin-muted italic text-center py-2">
                    Enable "Bubble Detection" in Global Settings to see tools.
                </div>
            )}

            {(showDetection || showEditor) && (
                <div className="pt-2 border-t border-skin-border/50">
                    <label className="text-[10px] uppercase font-bold text-skin-muted mb-1 block">{t(lang, 'pythonBackendLabel')}</label>
                    <input
                        type="text"
                        value={config.pythonBackendUrl}
                        onChange={(e) => onChange('pythonBackendUrl', e.target.value)}
                        className="w-full p-2 text-xs border border-skin-border rounded-lg bg-skin-surface focus:border-skin-primary transition-colors focus:ring-1 focus:ring-skin-primary/50"
                        placeholder="http://localhost:5001"
                    />
                    <p className="text-[9px] text-skin-muted mt-1 italic">{t(lang, 'pythonBackendTip')}</p>
                </div>
            )}

            {(showDetection || showEditor) && (
                <div className="pt-2 border-t border-skin-border/50">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                            <span className="truncate">{t(lang, 'eraseEngineLabel')}</span>
                            <HelpTip text={t(lang, 'eraseEngineDesc')} />
                        </span>
                        <select
                            value={config.eraseEngine}
                            onChange={(e) => onChange('eraseEngine', e.target.value as 'local' | 'flux' | 'hybrid' | 'lama')}
                            className="p-1 text-[10px] border border-skin-border rounded-lg bg-skin-surface text-skin-text shrink-0 focus:border-skin-primary focus:ring-1 focus:ring-skin-primary/50"
                        >
                            <option value="local">{t(lang, 'eraseEngineLocal')}</option>
                            <option value="hybrid">{t(lang, 'eraseEngineHybrid')}</option>
                            <option value="lama">{t(lang, 'eraseEngineLama')}</option>
                            <option value="flux">{t(lang, 'eraseEngineFlux')}</option>
                        </select>
                    </div>
                    {fluxFamily && (
                        <>
                            {/* FLUX 画布档位：画布越大越清晰，也越慢越吃显存（见 FLUX_CANVAS_TIERS） */}
                            <div className="flex items-center justify-between gap-2 mt-1.5">
                                <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                                    <span className="truncate">{t(lang, 'eraseEngineFluxCanvas')}</span>
                                    <HelpTip text={t(lang, 'eraseEngineFluxCanvasDesc')} />
                                </span>
                                <select
                                    value={config.fluxCanvas ?? 512}
                                    onChange={(e) => onChange('fluxCanvas', Number(e.target.value))}
                                    className="p-1 text-[10px] border border-skin-border rounded-lg bg-skin-surface text-skin-text shrink-0 focus:border-skin-primary focus:ring-1 focus:ring-skin-primary/50"
                                >
                                    {FLUX_CANVAS_TIERS.map((tier) => (
                                        <option key={tier} value={tier}>{tier}px</option>
                                    ))}
                                </select>
                            </div>
                            {/* 整页擦除：FLUX 与混合都可用（混合只有归 FLUX 的复杂框走整页） */}
                            {fluxFamily && (
                                <>
                                    <div className="flex items-center justify-between gap-2 mt-2">
                                        <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                                            <span className="truncate">{t(lang, 'eraseWholePage')}</span>
                                            <HelpTip text={t(lang, 'eraseWholePageDesc')} />
                                        </span>
                                        <label className="relative inline-flex items-center cursor-pointer shrink-0">
                                            <input
                                                type="checkbox"
                                                className="sr-only peer"
                                                checked={!!config.eraseWholePage}
                                                onChange={(e) => onChange('eraseWholePage', e.target.checked)}
                                            />
                                            <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                                        </label>
                                    </div>
                                    {/* 子开关：框外涂白（推荐）。只擦框内折进了下面的「高级设置」。 */}
                                    {config.eraseWholePage && (
                                        <>
                                            <div className="flex items-center justify-between gap-2 mt-1.5 pl-3">
                                                <span className="text-[10px] text-skin-text flex items-center gap-1 min-w-0">
                                                    <span className="truncate">{t(lang, 'eraseWholePageWhiteOutside')}</span>
                                                    <HelpTip text={t(lang, 'eraseWholePageWhiteOutsideDesc')} />
                                                </span>
                                                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                                                    <input
                                                        type="checkbox"
                                                        className="sr-only peer"
                                                        checked={!!config.eraseWholePageWhiteOutside}
                                                        onChange={(e) => onChange('eraseWholePageWhiteOutside', e.target.checked)}
                                                    />
                                                    <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                                                </label>
                                            </div>
                                            {/* 框外保留一圈原图（0~64px）：给 AI 一点真实像素当线索 */}
                                            {config.eraseWholePageWhiteOutside && (
                                                <div className="pl-3 mt-1">
                                                    <div className="flex justify-between text-[10px] text-skin-muted mb-1">
                                                        <span className="flex items-center gap-1 min-w-0">
                                                            <span className="truncate">{t(lang, 'eraseWholePageKeepRing')}</span>
                                                            <HelpTip text={t(lang, 'eraseWholePageKeepRingDesc')} />
                                                        </span>
                                                        <span className="font-mono text-skin-primary shrink-0">{config.eraseWholePageKeepRing ?? 0}px</span>
                                                    </div>
                                                    <input
                                                        type="range" min="0" max="64" step="1"
                                                        value={config.eraseWholePageKeepRing ?? 0}
                                                        onChange={(e) => onChange('eraseWholePageKeepRing', Number(e.target.value))}
                                                        className="w-full h-1 bg-skin-border rounded-lg appearance-none cursor-pointer accent-skin-primary"
                                                    />
                                                </div>
                                            )}
                                        </>
                                    )}
                                </>
                            )}
                            {/* 高级设置：平时折叠（无 CUDA 仍用 CPU / 只擦框内）。折叠行上留一个
                                圆点，免得用户忘了里面还有开关开着。 */}
                            <div className="mt-2">
                                <button
                                    onClick={() => setEraseAdvOpen(o => !o)}
                                    aria-expanded={eraseAdvOpen}
                                    className="flex items-center gap-1 text-[10px] font-bold text-skin-muted hover:text-skin-text transition-colors"
                                    title={t(lang, 'eraseEngineAdvanced')}
                                >
                                    <svg className={`w-3 h-3 transition-transform ${eraseAdvOpen ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" /></svg>
                                    <span>{t(lang, 'eraseEngineAdvanced')}</span>
                                    {(config.fluxAllowCpu || (config.eraseWholePage && config.eraseWholePageBoxes)) && (
                                        <span className="w-1.5 h-1.5 rounded-full bg-skin-primary" />
                                    )}
                                </button>
                                {eraseAdvOpen && (
                                    <div className="mt-1.5 p-2 rounded-lg border border-skin-border bg-skin-fill/30 space-y-1.5">
                                        {/* 头铁开关：默认关着时，没有 CUDA 的机器上后端直接 503 */}
                                        <label className="flex items-start gap-1.5 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                className="mt-0.5 shrink-0 cursor-pointer"
                                                checked={!!config.fluxAllowCpu}
                                                onChange={(e) => onChange('fluxAllowCpu', e.target.checked)}
                                            />
                                            <span className="text-[9px] text-skin-muted leading-tight">{t(lang, 'eraseEngineFluxAllowCpu')}</span>
                                        </label>
                                        {config.eraseWholePage && (
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[9px] text-skin-muted flex items-center gap-1 min-w-0">
                                                    <span className="truncate">{t(lang, 'eraseWholePageBoxes')}</span>
                                                    <HelpTip text={t(lang, 'eraseWholePageBoxesDesc')} />
                                                </span>
                                                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                                                    <input
                                                        type="checkbox"
                                                        className="sr-only peer"
                                                        checked={!!config.eraseWholePageBoxes}
                                                        onChange={(e) => onChange('eraseWholePageBoxes', e.target.checked)}
                                                    />
                                                    <div className="bg-gray-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:transition-all peer-checked:bg-skin-primary w-9 h-5 after:h-4 after:w-4" />
                                                </label>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </>
                    )}
                </div>
            )}
        </>
    );
};

/**
 * Memoized: the sidebar re-renders on every editor keystroke (the edited image
 * object changes, so Sidebar's own memo cannot hold), while this panel's own
 * props stay stable in that case - so it can skip those re-renders entirely.
 */
export const MangaToolsPanel = React.memo(MangaToolsPanelInner);