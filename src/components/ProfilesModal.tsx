// src/components/ProfilesModal.tsx - Save, rename, update, export, import and delete profiles.

import { memo, useState } from 'react';
import { Check, Download, Edit3, Layers, Play, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import type { SettingsProfile } from '../electron.d';
import { describeProfile } from '../utils/settingsProfiles';
import { ask } from '../utils/dialogs';
import { ModalShell } from './ModalShell';
import { profileNameError } from './profileMenu';

interface ProfilesModalProps {
  profiles: SettingsProfile[];
  /** The profile the shown settings match. */
  activeId: string | null;
  /** Why some profiles are hidden, or changes are not saved. */
  notice: string | null;
  /** Applying is not possible while a render runs or a finished queue item is shown. */
  canApply: boolean;
  /** Where a profile goes: "the project" or "this queue item". */
  targetLabel: string;
  /** Open with the new profile's name field focused. */
  startWithSave: boolean;
  onSaveCurrent: (name: string) => Promise<boolean>;
  onUpdateFromCurrent: (profile: SettingsProfile) => Promise<void>;
  onRename: (id: string, name: string) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
  onApply: (profile: SettingsProfile) => void;
  onExport: (profile: SettingsProfile) => Promise<void>;
  onImport: () => Promise<void>;
  onClose: () => void;
}

const LABEL = 'block text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500 mb-1';
const INPUT = 'w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] text-ink-200 focus:outline-none focus:border-accent-500 transition-colors placeholder-ink-500';
const ICON_BTN = 'w-7 h-7 rounded grid place-items-center text-ink-400 hover:text-ink-200 hover:bg-ink-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500';
const BUTTON = 'h-7 px-3 rounded-md inline-flex items-center justify-center gap-1.5 text-[12px] font-semibold border transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

export const ProfilesModal = memo<ProfilesModalProps>(({
  profiles,
  activeId,
  notice,
  canApply,
  targetLabel,
  startWithSave,
  onSaveCurrent,
  onUpdateFromCurrent,
  onRename,
  onDelete,
  onApply,
  onExport,
  onImport,
  onClose,
}) => {
  const [newName, setNewName] = useState('');
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const newNameError = newName ? profileNameError(newName, profiles) : null;
  const renameError = renaming ? profileNameError(renaming.name, profiles, renaming.id) : null;

  const save = async () => {
    if (saving || profileNameError(newName, profiles)) return;
    setSaving(true);
    try {
      if (await onSaveCurrent(newName)) setNewName('');
    } finally {
      setSaving(false);
    }
  };

  const commitRename = async () => {
    if (!renaming || renameError) return;
    const current = profiles.find(profile => profile.id === renaming.id);
    if (current?.name === renaming.name.trim() || await onRename(renaming.id, renaming.name)) setRenaming(null);
  };

  const confirmUpdate = async (profile: SettingsProfile) => {
    if (await ask({
      title: 'Update profile',
      message: `Replace the settings saved in "${profile.name}" with the current models, filters, encoding and processing settings?`,
      confirmLabel: 'Update',
    })) await onUpdateFromCurrent(profile);
  };

  const confirmDelete = async (profile: SettingsProfile) => {
    if (await ask({
      title: 'Delete profile',
      message: `Delete the profile "${profile.name}"? Videos and queue items it was applied to keep their settings.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    })) await onDelete(profile.id);
  };

  return (
    <ModalShell
      title="Profiles"
      icon={Layers}
      onClose={onClose}
      closeOnBackdrop
      className="w-[620px] max-w-[92vw] max-h-[86vh] flex flex-col"
      panelProps={{ role: 'dialog', 'aria-label': 'Profiles', 'data-profiles-modal': '' } as React.HTMLAttributes<HTMLDivElement>}
    >
      <div className="p-4 space-y-4 overflow-y-auto">
        <p className="text-[12px] text-ink-400 leading-relaxed">
          A profile keeps the filter chain (models and filters with their settings), the encoding (codec, quality, audio),
          the container, the processing format and the inference backend. Trim, picked tracks and colorimetry stay with each video.
          Applying one changes {targetLabel}; Ctrl+Z undoes the chain change.
        </p>

        {notice && (
          <p className="text-[12px] text-warn-400 bg-warn-500/10 border border-warn-500/30 rounded px-2.5 py-2 leading-snug">{notice}</p>
        )}

        <div>
          <label className={LABEL} htmlFor="new-profile-name">Save current settings as a new profile</label>
          <div className="flex items-start gap-2">
            <div className="flex-1">
              <input
                id="new-profile-name"
                type="text"
                value={newName}
                onChange={event => setNewName(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter') void save(); }}
                placeholder="e.g. Fast, Max quality, Anime 1080p"
                className={INPUT}
                autoFocus={startWithSave}
                maxLength={80}
              />
              {newNameError && <p className="text-[11px] text-bad-400 mt-1">{newNameError}</p>}
            </div>
            <button
              onClick={() => void save()}
              disabled={saving || !newName.trim() || !!newNameError}
              className={`${BUTTON} bg-accent-500 border-accent-500 text-accent-ink hover:bg-accent-400`}
            >
              Save
            </button>
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span className={LABEL}>Saved profiles</span>
            <button onClick={() => void onImport()} className={`${BUTTON} bg-ink-850 border-ink-750 text-ink-300 hover:bg-ink-800`} title="Add a profile from a .vkprofile file">
              <Download className="w-3.5 h-3.5" />
              Import…
            </button>
          </div>
          {profiles.length === 0 ? (
            <p className="text-[12px] text-ink-500 py-3">No profiles yet.</p>
          ) : (
            <ul className="border border-ink-800 rounded-md divide-y divide-ink-800" data-profile-list="">
              {profiles.map(profile => {
                const isRenaming = renaming?.id === profile.id;
                const isActive = profile.id === activeId;
                return (
                  <li key={profile.id} className={`flex items-center gap-2 px-2.5 py-2 ${isActive ? 'bg-accent-500/10' : ''}`}>
                    <div className="min-w-0 flex-1">
                      {isRenaming ? (
                        <div>
                          <input
                            type="text"
                            value={renaming.name}
                            onChange={event => setRenaming({ id: profile.id, name: event.target.value })}
                            onKeyDown={event => {
                              if (event.key === 'Enter') void commitRename();
                              if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); }
                            }}
                            className={INPUT}
                            aria-label="Profile name"
                            autoFocus
                            maxLength={80}
                          />
                          {renameError && <p className="text-[11px] text-bad-400 mt-1">{renameError}</p>}
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-1.5 text-[13px] text-ink-200 font-medium">
                            <span className="truncate">{profile.name}</span>
                            {isActive && <span className="text-[10px] font-display uppercase tracking-[0.1em] text-accent-400 flex-shrink-0">in use</span>}
                          </div>
                          <div className="text-[11.5px] text-ink-500 truncate">{describeProfile(profile.settings)}</div>
                        </>
                      )}
                    </div>
                    {isRenaming ? (
                      <>
                        <button className={ICON_BTN} onClick={() => void commitRename()} disabled={!!renameError} title="Save name" aria-label="Save name">
                          <Check className="w-4 h-4" />
                        </button>
                        <button className={ICON_BTN} onClick={() => setRenaming(null)} title="Cancel" aria-label="Cancel rename">
                          <X className="w-4 h-4" />
                        </button>
                      </>
                    ) : (
                      <div className="flex items-center gap-0.5 flex-shrink-0">
                        <button className={ICON_BTN} onClick={() => onApply(profile)} disabled={!canApply} title={`Apply to ${targetLabel}`} aria-label={`Apply ${profile.name}`}>
                          <Play className="w-3.5 h-3.5" />
                        </button>
                        <button className={ICON_BTN} onClick={() => void confirmUpdate(profile)} title="Update with the current settings" aria-label={`Update ${profile.name}`}>
                          <RefreshCw className="w-3.5 h-3.5" />
                        </button>
                        <button className={ICON_BTN} onClick={() => setRenaming({ id: profile.id, name: profile.name })} title="Rename" aria-label={`Rename ${profile.name}`}>
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button className={ICON_BTN} onClick={() => void onExport(profile)} title="Export to a .vkprofile file" aria-label={`Export ${profile.name}`}>
                          <Upload className="w-3.5 h-3.5" />
                        </button>
                        <button className={`${ICON_BTN} hover:text-bad-400`} onClick={() => void confirmDelete(profile)} title="Delete" aria-label={`Delete ${profile.name}`}>
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </ModalShell>
  );
});
