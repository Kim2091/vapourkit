// src/components/ProfileSwitcher.tsx - The title strip's profile menu: apply a saved profile in one click.

import { memo, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Layers, Plus, RefreshCw, Settings2 } from 'lucide-react';
import type { SettingsProfile } from '../electron.d';
import { describeProfile } from '../utils/settingsProfiles';
import type { SwitcherState } from './profileMenu';

interface ProfileSwitcherProps {
  profiles: SettingsProfile[];
  state: SwitcherState;
  disabled: boolean;
  /** Where a profile goes: "the project" or "this queue item". */
  targetLabel: string;
  onApply: (profile: SettingsProfile) => void;
  onSaveCurrent: () => void;
  onUpdateFromCurrent: (profile: SettingsProfile) => void;
  onManage: () => void;
}

const MENU_ITEM = 'w-full text-left px-3 py-2 flex items-center gap-2 text-[12.5px] text-ink-300 transition-colors hover:bg-ink-800 disabled:opacity-40 disabled:cursor-not-allowed';

export const ProfileSwitcher = memo<ProfileSwitcherProps>(({
  profiles,
  state,
  disabled,
  targetLabel,
  onApply,
  onSaveCurrent,
  onUpdateFromCurrent,
  onManage,
}) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClickOutside = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    document.addEventListener('keydown', onEscape);
    return () => {
      document.removeEventListener('mousedown', onClickOutside);
      document.removeEventListener('keydown', onEscape);
    };
  }, [open]);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div className="relative flex-shrink-0" ref={ref} data-profile-switcher="">
      <button
        onClick={() => setOpen(value => !value)}
        className={`inline-flex items-center gap-2 h-[26px] px-2.5 rounded-md border text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 max-w-[220px] ${
          state.activeId
            ? 'border-accent-500/45 bg-accent-500/12 text-accent-400'
            : 'border-ink-750 bg-ink-850 text-ink-400 hover:text-ink-200 hover:border-ink-700'
        }`}
        title={`Profile for ${targetLabel}: a saved set of models, filters, encoding and processing settings`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Layers className="w-3.5 h-3.5 flex-shrink-0" />
        <span className="hidden xl:inline font-display text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-500 flex-shrink-0">Profile</span>
        <span className={`truncate font-semibold ${state.activeId ? '' : 'text-ink-200'}`}>{state.label}</span>
        <ChevronDown className={`w-3.5 h-3.5 flex-shrink-0 text-ink-500 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div role="menu" className="absolute left-0 top-full mt-1 z-50 w-80 bg-ink-850 border border-ink-750 rounded-lg shadow-xl shadow-black/50 overflow-hidden">
          <div className="px-3 py-2 text-[10px] font-display uppercase tracking-[0.14em] text-ink-500 border-b border-ink-800">
            Apply to {targetLabel}
          </div>
          <div className="max-h-[320px] overflow-y-auto">
            {profiles.length === 0 ? (
              <p className="px-3 py-3 text-[12px] text-ink-500 leading-snug">
                No profiles yet. Set up a chain and encoding you like, then save it as a profile to switch to it in one click.
              </p>
            ) : profiles.map(profile => {
              const active = profile.id === state.activeId;
              return (
                <button
                  key={profile.id}
                  role="menuitemradio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={() => choose(() => onApply(profile))}
                  className={`w-full text-left px-3 py-2 flex items-start gap-2 transition-colors hover:bg-ink-800 disabled:opacity-40 disabled:cursor-not-allowed ${active ? 'bg-ink-800/60' : ''}`}
                >
                  <div className="w-4 pt-0.5 flex-shrink-0">
                    {active && <Check className="w-4 h-4 text-accent-500" />}
                  </div>
                  <div className="min-w-0">
                    <div className={`text-sm font-medium truncate ${active ? 'text-ink-200' : 'text-ink-300'}`}>{profile.name}</div>
                    <div className="text-xs text-ink-500 leading-snug truncate">{describeProfile(profile.settings)}</div>
                  </div>
                </button>
              );
            })}
          </div>
          <div className="border-t border-ink-800 py-1">
            {state.modifiedFrom && (
              <button role="menuitem" disabled={disabled} className={MENU_ITEM} onClick={() => choose(() => onUpdateFromCurrent(state.modifiedFrom!))}>
                <RefreshCw className="w-3.5 h-3.5 text-ink-500" />
                <span className="truncate">Update “{state.modifiedFrom.name}” with current settings</span>
              </button>
            )}
            <button role="menuitem" className={MENU_ITEM} onClick={() => choose(onSaveCurrent)}>
              <Plus className="w-3.5 h-3.5 text-ink-500" />
              Save current settings as a profile…
            </button>
            <button role="menuitem" className={MENU_ITEM} onClick={() => choose(onManage)}>
              <Settings2 className="w-3.5 h-3.5 text-ink-500" />
              Manage profiles…
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
