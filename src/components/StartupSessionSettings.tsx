import { useState } from 'react';
import { freshSessionOnStartup } from '../utils/startupSession';

export function StartupSessionSettings({ onChanged }: { onChanged?: () => void } = {}) {
  const [fresh, setFresh] = useState(freshSessionOnStartup);
  const toggle = () => {
    const next = !fresh;
    localStorage.setItem('freshSessionOnStartup', String(next));
    setFresh(next);
    onChanged?.();
  };
  return (
    <div className="px-3.5 py-3 border-b border-ink-800/70 flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[12.5px] font-medium text-ink-200">Start with a fresh session</p>
        <p className="text-[11px] text-ink-500 mt-0.5">
          Open an empty workspace on next launch. Saved queue jobs and exported workflows are always kept.
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={fresh}
        aria-label="Start with a fresh session on next launch"
        onClick={toggle}
        className={`relative w-9 h-5 rounded-full border transition-colors flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
          fresh ? 'bg-accent-500 border-accent-500' : 'bg-ink-800 border-ink-700'
        }`}
      >
        <span
          className={`absolute top-[2px] left-[2px] w-3.5 h-3.5 rounded-full transition-transform ${
            fresh ? 'translate-x-4 bg-accent-ink' : 'translate-x-0 bg-ink-300'
          }`}
        />
      </button>
    </div>
  );
}
