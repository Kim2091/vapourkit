import { EncodingSupportPanel } from './EncodingSupportPanel';
import { GuidedEncodingControls } from './GuidedEncodingControls';
// OutputSettingsPanel.tsx
import { memo, useState, useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Sliders, Gauge, Activity } from 'lucide-react';
import type { VideoInfo } from '../electron.d';
import type { Preset, Encoder } from '../../electron/ffmpegConfig';
import { PrivacyText } from './PrivacyVeil';
import { av1PixelFormatStep, ESSENTIAL_AV1_FORMAT, isEssentialAv1 } from '../utils/av1PixelFormat';
import { Section, SectionButton } from './Section';
import {
  getRecommendedCrfRange,
  supportsCrf,
  supportsPreset,
  getAvailableEncoders,
  getEncoderDisplayName,
  getEncoderShortName,
  getPresetDisplayName,
  getQualityLabel,
  qualityRisesWithValue,
  getQualityStep,
} from '../../electron/ffmpegConfig';
import {
  simpleArgsOf,
  simpleWithCodec,
  simpleWithEncoder,
  withEncodingMode,
  withSimpleEncoding,
  type EncodingSettings,
  type SimpleCodec,
  type SimpleEncoding,
} from '../../electron/encodingSettings';

interface OutputSettingsPanelProps {
  videoInfo: VideoInfo | null;
  outputPath: string;
  outputFormat: string;
  encoding: EncodingSettings;
  processingFormat: string;
  isProcessing: boolean;
  benchmarkMode: boolean;
  privacyMode: boolean;
  onFormatChange: (format: string) => void;
  onSelectOutputFile: () => void;
  onEncodingChange: (encoding: EncodingSettings) => void;
  onProcessingFormatChange: (format: string) => void;
  onBenchmarkModeChange: (enabled: boolean) => void;
  /** Opens the profile panel; absent where there is nothing to profile from here. */
  onProfile?: () => void;
  /** Why Profile is off, shown on hover. */
  profileDisabledReason?: string | null;
  /** Why the chosen format cannot hold this encode, in plain sentences (outputProblemsFor). */
  formatProblems?: string[];
}

export const OutputSettingsPanel = memo<OutputSettingsPanelProps>(({
  videoInfo,
  outputPath,
  outputFormat,
  encoding,
  processingFormat,
  isProcessing,
  benchmarkMode,
  privacyMode,
  onFormatChange,
  onSelectOutputFile,
  onEncodingChange,
  onProcessingFormatChange,
  onBenchmarkModeChange,
  onProfile,
  profileDisabledReason,
  formatProblems = [],
}: OutputSettingsPanelProps) => {
  const [isExpanded, setIsExpanded] = useState(false);

  // Load persisted expanded state on mount
  useEffect(() => {
    const loadExpandedState = async () => {
      try {
        const result = await window.electronAPI.getEncodingSettingsExpanded();
        setIsExpanded(result.expanded);
      } catch (error) {
        console.error('Failed to load encoding settings expanded state:', error);
      }
    };
    loadExpandedState();
  }, []);

  // Persist expanded state when it changes
  const handleToggleExpanded = async () => {
    const newExpanded = !isExpanded;
    setIsExpanded(newExpanded);
    try {
      await window.electronAPI.setEncodingSettingsExpanded(newExpanded);
    } catch (error) {
      console.error('Failed to save encoding settings expanded state:', error);
    }
  };

  // The mode is part of the settings shown (the project's or a queue
  // item's), and each mode edits only its own half of them.
  const showAdvanced = encoding.mode === 'advanced';
  const config = encoding.simple;
  const simpleArgs = simpleArgsOf(config);

  const handleToggleAdvancedMode = () => {
    onEncodingChange(withEncodingMode(encoding, showAdvanced ? 'simple' : 'advanced'));
  };

  const handleSimpleChange = (simple: SimpleEncoding) => {
    onEncodingChange(withSimpleEncoding(encoding, simple));
  };

  // CPU AV1 (SVT-AV1-Essential) always writes 10-bit 4:2:0, so the pixel
  // format is set to that while it is chosen, and the earlier choice comes
  // back when another encoder or codec is picked.
  const formatBeforeAv1 = useRef<string | null>(null);
  const withAv1PixelFormat = (next: SimpleEncoding) => {
    const step = av1PixelFormatStep({ from: config, to: next, processingFormat, remembered: formatBeforeAv1.current });
    formatBeforeAv1.current = step.remembered;
    if (step.set) onProcessingFormatChange(step.set);
    handleSimpleChange(next);
  };

  const handleCodecChange = (codec: SimpleCodec) => {
    // ProRes only supports YUV422P10 and YUV444P10 - auto-select if current format is incompatible
    if (codec === 'prores') {
      if (!['mov', 'mkv'].includes(outputFormat)) onFormatChange('mov');
      const proresCompatibleFormats = ['vs.YUV422P10', 'vs.YUV444P10'];
      if (!proresCompatibleFormats.includes(processingFormat)) {
        onProcessingFormatChange('vs.YUV422P10');
      }
    }
    // MOV cannot hold AV1: MP4 is the same family and can.
    if (codec === 'av1' && outputFormat === 'mov') onFormatChange('mp4');
    withAv1PixelFormat(simpleWithCodec(config, codec));
  };

  const handleEncoderChange = (encoder: Encoder) => {
    withAv1PixelFormat(simpleWithEncoder(config, encoder));
  };

  const handlePresetChange = (preset: Preset) => {
    handleSimpleChange({ ...config, preset });
  };

  const handleCrfChange = (quality: number) => {
    handleSimpleChange({ ...config, quality });
  };

  const handleCustomArgsChange = (customArgs: string) => {
    onEncodingChange({ ...encoding, customArgs });
  };

  const crfRange = getRecommendedCrfRange(config.codec, config.encoder);
  const qualityStep = getQualityStep(config.codec, config.encoder);
  const essentialAv1 = isEssentialAv1(config);
  // A setting from another system keeps showing its encoder until it is changed.
  const offered = window.electronAPI?.capabilities?.videoEncoders;
  const availableEncoders = getAvailableEncoders(config.codec).filter(encoder => !offered || offered.includes(encoder) || encoder === config.encoder);
  const risingQuality = qualityRisesWithValue(config.encoder);

  return (
    <Section
      title="Output"
      meta={benchmarkMode ? 'benchmark — output discarded' : outputFormat.toUpperCase()}
      actions={<>
        <SectionButton
          onClick={() => onBenchmarkModeChange(!benchmarkMode)}
          disabled={isProcessing}
          active={benchmarkMode}
          title="Benchmark mode: discard the output and measure processing speed only"
        >
          <Gauge className="w-3 h-3" />
          Benchmark
        </SectionButton>
        {onProfile && (
          <SectionButton
            onClick={onProfile}
            disabled={isProcessing || !!profileDisabledReason}
            title={profileDisabledReason ?? 'Measure: run a short stretch from the playhead and see which step holds the run back'}
          >
            <Activity className="w-3 h-3" />
            Measure
          </SectionButton>
        )}
      </>}
    >

      {/* Benchmark Mode Info */}
      {benchmarkMode && (
        <div className="px-3 py-2 border-b border-ink-900">
          <div className="flex items-center gap-2 px-2.5 py-2 bg-warn-500/10 border border-warn-500/25 rounded">
            <Gauge className="w-3.5 h-3.5 text-warn-400 flex-shrink-0" />
            <p className="text-[11.5px] text-warn-400">
              Output will be discarded. Measures processing speed only.
            </p>
          </div>
        </div>
      )}

      {/* Always Visible: Format & Save Location (hidden in benchmark mode) */}
      {!benchmarkMode && (
      <div className="px-3 py-2.5 space-y-2.5 border-b border-ink-900">
        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="block text-[10.5px] font-display font-semibold uppercase tracking-[0.1em] text-ink-500 mb-1">
              Format
            </label>
            <select
              value={outputFormat}
              onChange={(e) => onFormatChange(e.target.value)}
              disabled={isProcessing}
              className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="mkv">MKV</option>
              <option value="mp4">MP4</option>
              <option value="mov" disabled={!showAdvanced && config.codec === 'av1'}>{!showAdvanced && config.codec === 'av1' ? 'MOV (not with AV1)' : 'MOV'}</option>
              <option value="avi">AVI</option>
            </select>
          </div>
          <div>
            <label className="block text-[10.5px] font-display font-semibold uppercase tracking-[0.1em] text-ink-500 mb-1">Save to</label>
            <button
              onClick={onSelectOutputFile}
              disabled={!videoInfo || isProcessing}
              className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-left text-[12.5px] hover:border-ink-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed truncate"
            >
              {outputPath ? (
                <span className="truncate block">
                  <PrivacyText
                    enabled={privacyMode}
                    value={outputPath.split('\\').pop()?.split('/').pop() || outputPath}
                    maskLength={12}
                  />
                </span>
              ) : (
                <span className="text-ink-500">Browse...</span>
              )}
            </button>
          </div>
        </div>

        {formatProblems.map(problem => (
          <p key={problem} role="alert" className="text-[11px] text-warn-400 leading-snug">{problem}</p>
        ))}

        {/* Encoding Settings Expand/Collapse */}
        <button
          onClick={handleToggleExpanded}
          disabled={isProcessing}
          className="w-full h-7 flex items-center justify-between px-2 bg-ink-850 border border-ink-750 rounded hover:border-ink-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed group"
        >
          <div className="flex items-center gap-2">
            {isExpanded ? (
              <ChevronUp className="w-4 h-4 text-accent-500 group-hover:text-accent-500 transition-colors" />
            ) : (
              <ChevronDown className="w-4 h-4 text-ink-400 group-hover:text-accent-500 transition-colors" />
            )}
            <span className="text-[12.5px] text-ink-300 group-hover:text-ink-100 transition-colors">
              Encoding
            </span>
            {!showAdvanced && (
              <>
                <span className="text-xs text-accent-500 bg-accent-500/10 px-2 py-0.5 rounded">
                  {config.codec.toUpperCase()}
                </span>
                {availableEncoders.length > 1 && (
                  <span className="text-xs text-ink-400 bg-ink-800 px-2 py-0.5 rounded">
                    {getEncoderShortName(config.encoder)}
                  </span>
                )}
              </>
            )}
            {showAdvanced && (
              <span className="text-xs text-accent-500 bg-accent-500/10 px-2 py-0.5 rounded">
                Custom
              </span>
            )}
          </div>
          <span className="text-[10.5px] text-ink-500 group-hover:text-ink-400 transition-colors">
            {isExpanded ? 'Hide' : 'Show'}
          </span>
        </button>
      </div>
      )}

      {/* Expandable Encoding Settings (hidden in benchmark mode) */}
      {!benchmarkMode && isExpanded && (
        <div className="px-4 pb-3 border-t border-ink-900 pt-3">
          <div className="space-y-3">
          {/* Simple Mode */}
          {!showAdvanced && (
            <>
            {/* Codec Selection */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500">
                  Video Codec
                </label>
                {/* Advanced Mode Toggle */}
                <button
                  onClick={handleToggleAdvancedMode}
                  disabled={isProcessing}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 bg-ink-900 text-ink-400 border border-ink-700 hover:border-ink-600 hover:text-ink-300"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  Advanced
                </button>
              </div>
              <select
                value={config.codec}
                onChange={(e) => handleCodecChange(e.target.value as SimpleCodec)}
                disabled={isProcessing}
                className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <option value="h264">H.264 (AVC)</option>
                <option value="h265">H.265 (HEVC)</option>
                <option value="av1">AV1</option>
                <option value="prores">ProRes</option>
              </select>
            </div>

            {/* Pixel Format Selection (moved here) */}
            <div>
              <label className="block text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500 mb-1.5">
                Pixel Format
              </label>
              <select
                value={essentialAv1 ? ESSENTIAL_AV1_FORMAT : processingFormat}
                onChange={(e) => onProcessingFormatChange(e.target.value)}
                disabled={isProcessing || essentialAv1}
                title={essentialAv1 ? 'CPU AV1 always writes 10-bit 4:2:0. Pick another encoder or codec to choose a different format.' : undefined}
                className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <option value="vs.YUV420P8" disabled={config.codec === 'prores'}>YUV 4:2:0 8-Bit</option>
                <option value="vs.YUV420P10" disabled={config.codec === 'prores'}>YUV 4:2:0 10-Bit</option>
                <option value="vs.YUV422P10">YUV 4:2:2 10-Bit</option>
                <option value="vs.YUV444P8" disabled={config.codec === 'prores'}>YUV 4:4:4 8-Bit</option>
                <option value="vs.YUV444P10">YUV 4:4:4 10-Bit</option>
                <option value="vs.RGB24" disabled={config.codec === 'prores'}>RGB 8-Bit</option>
                <option value="match_input" disabled={config.codec === 'prores'}>Same as Input (Not Recommended)</option>
              </select>
              {essentialAv1 && (
                <p className="text-[10.5px] text-ink-500 mt-1">
                  Set by CPU AV1, which always writes 10-bit 4:2:0.
                </p>
              )}
            </div>

            {/* Encoder Selection */}
            {availableEncoders.length > 1 && (
              <div>
                <label className="block text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500 mb-1.5">
                  Encoder
                </label>
                <select
                  value={config.encoder}
                  onChange={(e) => handleEncoderChange(e.target.value as Encoder)}
                  disabled={isProcessing}
                  className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {availableEncoders.map((encoder) => (
                    <option key={encoder} value={encoder}>
                      {getEncoderDisplayName(encoder)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Preset Selection (not for ProRes) */}
            {supportsPreset(config.codec, config.encoder) && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500">
                    Encoding Speed
                  </label>
                  <span className="text-[10.5px] text-ink-500">
                    {getPresetDisplayName(config.preset)}
                  </span>
                </div>
                <select
                  value={config.preset}
                  onChange={(e) => handlePresetChange(e.target.value as Preset)}
                  disabled={isProcessing}
                  className="w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {config.encoder === 'nvidia' && (
                    <>
                      <option value="p1">P1 - Fastest</option>
                      <option value="p2">P2 - Faster</option>
                      <option value="p3">P3 - Fast</option>
                      <option value="p4">P4 - Medium</option>
                      <option value="p5">P5 - Slow</option>
                      <option value="p6">P6 - Slower</option>
                      <option value="p7">P7 - Slowest (Recommended)</option>
                    </>
                  )}
                  {config.encoder === 'amd' && (
                    <>
                      <option value="speed">Speed - Fast Encode</option>
                      <option value="balanced">Balanced</option>
                      <option value="quality">Quality - Best (Recommended)</option>
                    </>
                  )}
                  {config.encoder === 'intel' && (
                    <>
                      <option value="veryfast">Very Fast</option>
                      <option value="faster">Faster</option>
                      <option value="fast">Fast</option>
                      <option value="medium">Medium</option>
                      <option value="slow">Slow</option>
                      <option value="slower">Slower</option>
                      <option value="veryslow">Very Slow (Recommended)</option>
                    </>
                  )}
                  {config.encoder === 'software' && config.codec !== 'av1' && (
                    <>
                      <option value="ultrafast">Ultra Fast</option>
                      <option value="superfast">Super Fast</option>
                      <option value="veryfast">Very Fast</option>
                      <option value="faster">Faster</option>
                      <option value="fast">Fast</option>
                      <option value="medium">Medium (Recommended)</option>
                      <option value="slow">Slow</option>
                      <option value="slower">Slower</option>
                      <option value="veryslow">Very Slow</option>
                    </>
                  )}
                  {essentialAv1 && (
                    <>
                      <option value="faster">Faster</option>
                      <option value="fast">Fast</option>
                      <option value="medium">Medium (Recommended)</option>
                      <option value="slow">Slow</option>
                      <option value="slower">Slower (Best Quality)</option>
                    </>
                  )}
                </select>
                {essentialAv1 && (
                  <p className="text-[10.5px] text-ink-500 mt-1">
                    Encoded with SVT-AV1-Essential, always in 10-bit. Slower speeds give smaller files at the same quality.
                  </p>
                )}
              </div>
            )}

            {/* CRF Quality (not for ProRes) */}
            {supportsCrf(config.codec) && config.rateControl !== 'bitrate' && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500">
                    Quality
                  </label>
                  <span className="text-sm font-medium text-accent-500">
                    {getQualityLabel(config.encoder)} {config.quality}
                  </span>
                </div>
                <input
                  type="range"
                  min={crfRange.min}
                  max={crfRange.max}
                  step={qualityStep}
                  value={config.quality}
                  onChange={(e) => handleCrfChange(parseFloat(e.target.value))}
                  disabled={isProcessing}
                  className="w-full h-2 bg-ink-900 rounded-lg appearance-none cursor-pointer accent-accent-500 disabled:opacity-50"
                />
                <div className="flex justify-between text-[10.5px] text-ink-500 mt-1">
                  <span>{risingQuality ? 'Smaller file' : 'Best'} ({crfRange.min})</span>
                  <span>Default ({crfRange.default})</span>
                  <span>{risingQuality ? 'Best' : 'Smaller file'} ({crfRange.max})</span>
                </div>
                {essentialAv1 && (
                  <p className="text-[10.5px] text-ink-500 mt-1">
                    Quarter steps. For reference, the encoder's own quality levels are CRF 20, 25, 30, 35 and 40 (highest to lowest) up to 1080p, and 5 higher each above 1080p.
                  </p>
                )}
              </div>
            )}
            <GuidedEncodingControls value={config} onChange={handleSimpleChange} onProcessingFormatChange={onProcessingFormatChange} outputFormat={outputFormat} disabled={isProcessing} />
          </>
        )}

        {/* Advanced Mode - Raw FFmpeg Args */}
        {showAdvanced && (
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500">
                FFmpeg Arguments
              </label>
              {/* Advanced Mode Toggle */}
              <button
                onClick={handleToggleAdvancedMode}
                disabled={isProcessing}
                className="px-3 py-1.5 text-xs font-medium rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 bg-accent-500/20 text-accent-500 border border-accent-500/30 hover:bg-accent-500/30"
              >
                <Sliders className="w-3.5 h-3.5" />
                Advanced
              </button>
            </div>
            <textarea
              aria-label="Advanced FFmpeg arguments"
              value={encoding.customArgs}
              onChange={(e) => handleCustomArgsChange(e.target.value)}
              disabled={isProcessing}
              placeholder={simpleArgs}
              rows={3}
              className="w-full bg-ink-850 border border-ink-750 rounded px-2 py-1.5 focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 text-sm font-mono resize-none"
            />
            <div className="flex items-center justify-between gap-2 mt-1.5">
              <p className="text-[10.5px] text-ink-500">
                Starts from the current normal settings automatically. Changing normal settings or reopening Advanced regenerates these arguments.
              </p>
            </div>
          </div>
        )}

        </div>
      </div>
      )}
      {!benchmarkMode && <div className="px-3 pb-3"><EncodingSupportPanel encoding={encoding} processingFormat={processingFormat} disabled={isProcessing} onChange={onEncodingChange} onProcessingFormatChange={onProcessingFormatChange} /></div>}
    </Section>
  );
});
