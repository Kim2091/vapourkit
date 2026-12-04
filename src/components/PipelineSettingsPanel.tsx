import { useEffect, useState } from 'react';
import { DEFAULT_PIPELINE_SETTINGS, type PipelineSettings } from '../../electron/pipelineSettings';

export function PipelineSettingsPanel({ onChanged }: { onChanged?: (msg?: string) => void } = {}) {
  const [settings, setSettings] = useState<PipelineSettings>(DEFAULT_PIPELINE_SETTINGS);
  const [fpsDraft, setFpsDraft] = useState<string>(String(DEFAULT_PIPELINE_SETTINGS.previewFps));
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    window.electronAPI.getPipelineSettings()
      .then(value => {
        if (active) {
          setSettings(value);
          setFpsDraft(String(value.previewFps));
          setReady(true);
        }
      })
      .catch(error => setMessage(String(error)));
    return () => { active = false; };
  }, []);

  const persist = async (next: PipelineSettings) => {
    setSettings(next);
    try {
      await window.electronAPI.setPipelineSettings(next);
      setMessage('Saved for the next render.');
      onChanged?.('Saved for next render');
    } catch (error) {
      setMessage(String(error));
    }
  };

  return (
    <div className="space-y-2" aria-label="Encoding preview">
      <div className="flex items-baseline justify-between">
        <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">
          Encoding Preview
        </p>
        <span className="text-[11px] text-ink-500">Applies on next render</span>
      </div>
      <fieldset disabled={!ready} className="rounded-lg border border-ink-800 bg-ink-900 overflow-hidden divide-y divide-ink-800/70 disabled:opacity-50">
        <div className="px-3.5 py-2.5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <label htmlFor="encoding-preview-height" className="text-[12.5px] font-medium text-ink-200 block">
              Preview resolution height
            </label>
            <p className="text-[11px] text-ink-500 mt-0.5">
              Downscales the live preview branch during renders to reduce overhead. Disable preview to omit it entirely.
            </p>
          </div>
          <select
            id="encoding-preview-height"
            aria-label="Encoding preview height"
            className="h-7 px-2 rounded bg-ink-950 border border-ink-750 text-[12px] text-ink-200 focus:outline-none focus:border-accent-500 flex-shrink-0"
            value={settings.previewHeight}
            onChange={e => void persist({ ...settings, previewHeight: Number(e.target.value) })}
          >
            {[180, 360, 480, 720, 1080].map(n => <option key={n} value={n}>{n} px</option>)}
          </select>
        </div>
        <div className="px-3.5 py-2.5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <label htmlFor="encoding-preview-fps" className="text-[12.5px] font-medium text-ink-200 block">
              Preview update rate
            </label>
            <p className="text-[11px] text-ink-500 mt-0.5">
              Frames per second pushed to the preview window while rendering (0.1–5.0 fps).
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <input
              id="encoding-preview-fps"
              aria-label="Encoding preview frames per second"
              type="text"
              inputMode="decimal"
              className="w-16 h-7 px-2 rounded bg-ink-950 border border-ink-750 text-[12px] font-mono tabular-nums text-right text-ink-200 focus:outline-none focus:border-accent-500"
              value={fpsDraft}
              onChange={e => {
                const raw = e.target.value;
                setFpsDraft(raw);
                const v = Number(raw);
                if (raw.trim() !== '' && Number.isFinite(v) && v >= 0.1 && v <= 5) {
                  void persist({ ...settings, previewFps: v });
                }
              }}
              onBlur={() => {
                const v = Number(fpsDraft);
                if (fpsDraft.trim() !== '' && Number.isFinite(v)) {
                  const clamped = Math.round(Math.min(5, Math.max(0.1, v)) * 10) / 10;
                  setFpsDraft(String(clamped));
                  if (clamped !== settings.previewFps) void persist({ ...settings, previewFps: clamped });
                } else {
                  setFpsDraft(String(settings.previewFps));
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
            <span className="text-[11px] text-ink-500">fps</span>
          </div>
        </div>
      </fieldset>
      {message && <p role="status" className="text-[11px] text-accent-400">{message}</p>}
    </div>
  );
}
