import { memo, useCallback, useEffect, useState } from 'react';
import type { PackageVersionsResult } from '../electron.d';

/** What happens to the packages at the next start, as one plain sentence. */
export function packageVersionsText({ keep, changed }: PackageVersionsResult): string {
  const list = changed.map(({ name, installed, tested }) => (keep
    ? `${name} ${installed} (tested with ${tested})`
    : `${name} ${installed} → ${tested}`)).join(', ');
  if (keep) return changed.length > 0 ? `Kept as you installed them: ${list}.` : 'You have not changed any package, so there is nothing to keep yet.';
  return changed.length > 0
    ? `The next start puts these back to the tested version: ${list}.`
    : 'Every package is at the version Vapourkit was tested with.';
}

/** Whether launch leaves the Python packages the user changed alone (electron/pythonEnv/keptPackages.ts). Loads and saves itself. */
export const PackageVersionsSettings = memo(({ onChanged }: { onChanged?: () => void }) => {
  const [result, setResult] = useState<PackageVersionsResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.getPackageVersions()
      .then(loaded => { if (!cancelled) setResult(loaded); })
      .catch(error => console.error('Failed to read the package versions:', error));
    return () => { cancelled = true; };
  }, []);

  const toggle = useCallback(async (keep: boolean) => {
    try {
      setResult(await window.electronAPI.setKeepChangedPackages(keep));
      onChanged?.();
    } catch (error) {
      console.error('Failed to save the package version setting:', error);
    }
  }, [onChanged]);

  if (!result) return null;
  return (
    <div className="space-y-2">
      <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Python packages</p>
      <div className="rounded-lg border border-ink-800 bg-ink-900 px-3.5 py-3 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[12.5px] font-medium text-ink-200">Keep package versions I changed</p>
          <p className="text-[11px] text-ink-500 mt-0.5">
            At every start Vapourkit puts its Python packages, such as vsjetpack, back to the versions it was tested with. Turn this on
            to keep the ones you upgraded or downgraded yourself. Filters may stop working with other versions; if something breaks,
            turn this off and restart before reporting it.
          </p>
          <p className={`text-[11px] mt-1.5 ${result.changed.length > 0 ? 'text-warn-300' : 'text-ink-400'}`}>{packageVersionsText(result)}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={result.keep}
          aria-label="Keep package versions I changed"
          onClick={() => void toggle(!result.keep)}
          className={`relative w-9 h-5 rounded-full border transition-colors flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
            result.keep ? 'bg-accent-500 border-accent-500' : 'bg-ink-800 border-ink-700'
          }`}
        >
          <span
            className={`absolute top-[2px] left-[2px] w-3.5 h-3.5 rounded-full transition-transform ${
              result.keep ? 'translate-x-4 bg-accent-ink' : 'translate-x-0 bg-ink-300'
            }`}
          />
        </button>
      </div>
    </div>
  );
});
