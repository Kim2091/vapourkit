// The post-update notice.
//
// An update keeps data\, so it has to say what it did there: what it changed on
// its own, and which of the user's edited filters it left alone and why. The
// decisions come from the main process fresh on every open (see
// electron/templateReconcile.ts), so they always describe the files on disk.
// The notice opens itself once per update; after that it waits in Settings
// until every decision is made and it is cleared.

import { memo, useCallback, useEffect, useState } from 'react';
import { ArchiveRestore, CheckCircle, ChevronDown, ChevronRight, FolderOpen, PackageCheck, Wrench } from 'lucide-react';
import { ModalSectionHeader as SectionHeader } from './ModalSectionHeader';
import type { FilesBesideApp, SettingsResetInfo, TemplateDecision, TemplateDecisionChoice, UpdateReport, UpdateReportSnapshot } from '../electron';
import { ModalShell } from './ModalShell';

interface UpdateReportModalProps {
  show: boolean;
  onClose: () => void;
}

/** "QTGMC _Old_.vkfilter" → "QTGMC (Old)": filenames spell parentheses as underscores. */
export function templateDisplayName(file: string): string {
  return file.replace(/\.vkfilter$/, '').replace(/ _([^_]+)_/g, ' ($1)');
}

const buttonBase = 'h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const primaryButton = `${buttonBase} bg-accent-500 text-ink-950 hover:bg-accent-400`;
const quietButton = `${buttonBase} bg-ink-850 border border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700`;

const DecisionRow = memo<{
  decision: TemplateDecision;
  toVersion: string;
  busy: boolean;
  onResolve: (file: string, choice: TemplateDecisionChoice) => void;
}>(({ decision, toVersion, busy, onResolve }) => {
  const outdated = decision.kind === 'edited-outdated';
  const reason = outdated
    ? `You edited this filter, and ${toVersion} includes a newer version of it.`
    : decision.replacement
      ? `No longer included under this name: it is ${decision.replacement} now. Your edit was kept, but it may be out of date.`
      : 'No longer included, usually because the plugin it needs is not available. Your edit was kept, but it will probably fail if used.';

  return (
    <div className="px-4 py-2.5 border-b border-ink-900 flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium text-ink-100 truncate">{decision.name}</p>
        <p className="text-[11px] leading-relaxed text-ink-500 mt-0.5">{reason}</p>
      </div>
      <div className="flex gap-1.5 flex-shrink-0 pt-0.5">
        {outdated ? (
          <>
            <button className={primaryButton} disabled={busy} onClick={() => onResolve(decision.file, 'replace')}>
              Use new version
            </button>
            <button className={quietButton} disabled={busy} onClick={() => onResolve(decision.file, 'keep')}>
              Keep mine
            </button>
          </>
        ) : (
          <>
            <button className={primaryButton} disabled={busy} onClick={() => onResolve(decision.file, 'remove')}>
              Remove
            </button>
            <button className={quietButton} disabled={busy} onClick={() => onResolve(decision.file, 'keep')}>
              Keep
            </button>
          </>
        )}
      </div>
    </div>
  );
});

/** One collapsible line of what the update did on its own. */
const DoneRow = memo<{ label: string; items: string[]; format?: (item: string) => string }>(({ label, items, format }) => {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="border-b border-ink-900">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="w-full h-8 flex items-center gap-2 px-4 text-left text-[12.5px] text-ink-300 hover:bg-ink-850 transition-colors"
      >
        <Chevron className="w-3.5 h-3.5 text-ink-500 flex-shrink-0" />
        <span className="flex-1 truncate">{label}</span>
        <span className="font-mono text-[11px] text-ink-500 tabular-nums">{items.length}</span>
      </button>
      {open && (
        <p className="px-4 pb-2.5 pl-[38px] text-[11px] leading-relaxed text-ink-400">
          {items.map(item => (format ? format(item) : item)).join(', ')}
        </p>
      )}
    </div>
  );
});

/**
 * What happened to the user's own files beside the exe when the version
 * updated from (2.2.0-RC1 or RC2) moved them aside: put back, renamed, or
 * kept in a folder it names. Says only what was actually done.
 */
export const FilesBesideAppSection = memo<{ files: FilesBesideApp }>(({ files }) => {
  const notBack = files.kept.length > 0 || files.backupKeptIn !== null;
  // This version's own update moves only files the new version has a name for.
  const onlyRenamed = !notBack && files.restored.length === 0;
  return (
    <section>
      <SectionHeader icon={FolderOpen} title="Your files beside Vapourkit.exe" />
      <p className="px-4 py-2.5 border-b border-ink-900 text-[11px] leading-relaxed text-ink-400">
        {onlyRenamed
          ? 'The new version has files with the same names as some of yours, so yours were kept beside them under a new name. Nothing was deleted.'
          : <>The version you updated from moves everything beside Vapourkit.exe out of the way while it updates, and would
            have removed your own files with its old files. {notBack ? 'Most of them were moved back; nothing was deleted.' : 'They were all moved back.'}</>}
      </p>
      <DoneRow label="Put back where they were" items={files.restored} />
      <DoneRow
        label="Put back under a new name (the new version has a file with the same name)"
        items={files.renamed.map(entry => `${entry.name} is now ${entry.as}`)}
      />
      {files.kept.length > 0 && (
        <div className="px-4 py-2.5 border-b border-ink-900 bg-warn-500/5">
          <p className="text-[11.5px] leading-relaxed text-warn-300">
            These could not be put back, so they were moved to <span className="font-mono break-all select-text">{files.keptIn}</span>:
          </p>
          <p className="text-[11px] leading-relaxed text-ink-400 mt-1 select-text">{files.kept.join(', ')}</p>
        </div>
      )}
      {files.backupKeptIn && (
        <div className="px-4 py-2.5 border-b border-ink-900 bg-warn-500/5">
          <p className="text-[11.5px] leading-relaxed text-warn-300">
            Some files could not be moved at all, so everything that was in the Vapourkit folder before the update, those
            included, was kept in <span className="font-mono break-all select-text">{files.backupKeptIn}</span>.
          </p>
        </div>
      )}
    </section>
  );
});

/**
 * The notice's first lines: what was kept. Says nothing was set up again
 * only when a set-up data folder was brought up to date for this update, and
 * never that the settings were kept when they could not be read this session
 * (the "Settings reset" message, which opens before this notice).
 */
export const UpdateSummary = memo<{ report: UpdateReport; settingsReset?: SettingsResetInfo | null }>(({ report, settingsReset }) => {
  const dataKept = report.dataFolderKept !== false;
  const from = report.fromVersion ? `Updated from ${report.fromVersion}.` : '';
  const kept = settingsReset
    ? 'The rest of the data folder was kept as it was: your workflows, custom filters, models, TensorRT engines and Python environment.'
    : 'The data folder was kept as it was: your settings, workflows, custom filters, models, TensorRT engines and Python environment.';
  return (
    <div className="px-4 py-3 border-b border-ink-900 flex items-start gap-3">
      <CheckCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-ok-400" />
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium text-ok-400">
          {dataKept ? `${from ? `${from} ` : ''}Nothing was set up again.` : from || `Updated to ${report.toVersion}.`}
        </p>
        {settingsReset && (
          <p className="text-[11px] leading-relaxed text-warn-300 mt-0.5">
            Your settings file could not be read, so settings started from the defaults (the Settings reset message said so).{' '}
            {settingsReset.setAsideTo
              ? <>Your old settings were kept in <span className="font-mono break-all select-text">{settingsReset.setAsideTo}</span>.</>
              : <>The settings file <span className="font-mono break-all select-text">{settingsReset.configFile}</span> was left as it is.</>}
          </p>
        )}
        {dataKept && <p className="text-[11px] leading-relaxed text-ink-500 mt-0.5">{kept}</p>}
      </div>
    </div>
  );
});

export const UpdateReportModal = memo<UpdateReportModalProps>(({ show, onClose }) => {
  const [snapshot, setSnapshot] = useState<UpdateReportSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backedUp, setBackedUp] = useState(false);

  useEffect(() => {
    if (!show) return;
    setError(null);
    window.electronAPI.getUpdateReport()
      .then(setSnapshot)
      .catch(err => setError(err instanceof Error ? err.message : String(err)));
  }, [show]);

  const resolve = useCallback(async (file: string, choice: TemplateDecisionChoice) => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.electronAPI.resolveTemplateDecision(file, choice);
      setSnapshot({ report: result.report, decisions: result.decisions, settingsReset: result.settingsReset });
      if (result.backupPath) setBackedUp(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const report: UpdateReport | null = snapshot?.report ?? null;
  const decisions = snapshot?.decisions ?? [];
  const settled = decisions.length === 0;

  // Closing with everything decided retires the report; with decisions left,
  // it stays reachable from Settings.
  const close = useCallback(async () => {
    if (settled && report) {
      await window.electronAPI.clearUpdateReport().catch(() => undefined);
    }
    onClose();
  }, [settled, report, onClose]);

  if (!show) return null;

  const toVersion = report?.toVersion ?? 'this version of Vapourkit';
  const nothingElse = report && [
    report.templatesUpdated, report.templatesRemoved, report.templatesAdded, report.packagesInstalled, report.pluginsUpdated,
    report.scriptsUpdated ?? [], report.scriptsKept ?? [],
  ].every(list => list.length === 0);

  return (
    <ModalShell
      title={report ? `Updated to ${report.toVersion}` : 'Edited filters'}
      icon={PackageCheck}
      onClose={() => void close()}
      closeLabel="Close update notes"
      closeOnEscape={false}
      className="max-w-2xl w-full max-h-[90vh] overflow-hidden flex flex-col"
    >
      <div className="flex-1 overflow-y-auto">
        {report && <UpdateSummary report={report} settingsReset={snapshot?.settingsReset} />}

        {report?.besideApp && <FilesBesideAppSection files={report.besideApp} />}

        {decisions.length > 0 && (
          <section>
            <SectionHeader icon={Wrench} title={`Needs a decision (${decisions.length})`} />
            <p className="px-4 py-2.5 border-b border-ink-900 text-[11px] leading-relaxed text-ink-400">
              You changed these filters, so the update left them alone. Replacing or removing one saves your copy first.
              Saved workflows keep their own copy of each step, so nothing here changes them.
            </p>
            {decisions.map(decision => (
              <DecisionRow key={decision.file} decision={decision} toVersion={toVersion} busy={busy} onResolve={resolve} />
            ))}
          </section>
        )}

        {report && report.dataFolderKept !== false && (
          <section className={decisions.length > 0 ? 'mt-2 border-t border-ink-700' : ''}>
            <SectionHeader icon={PackageCheck} title="Done automatically" />
            {nothingElse ? (
              <p className="px-4 py-2.5 border-b border-ink-900 text-[11px] text-ink-500">Nothing else needed changing.</p>
            ) : (
              <>
                <DoneRow label="Filters updated to the new version" items={report.templatesUpdated} format={templateDisplayName} />
                <DoneRow label="Filters removed (no longer included)" items={report.templatesRemoved} format={templateDisplayName} />
                <DoneRow label="New filters" items={report.templatesAdded} format={templateDisplayName} />
                <DoneRow label="Python packages installed" items={report.packagesInstalled} />
                <DoneRow label="Plugins updated" items={report.pluginsUpdated} />
                <DoneRow label="VapourSynth scripts updated" items={report.scriptsUpdated ?? []} />
                <DoneRow label="Scripts you edited, kept as they were (new versions not installed)" items={report.scriptsKept ?? []} />
              </>
            )}
            <p className="px-4 py-2.5 text-[11px] leading-relaxed text-ink-500">
              Only filters and scripts you had not changed were updated or removed. Reinstalling plugins restores every shipped script, saving your edited ones first.
            </p>
          </section>
        )}

        {error && (
          <div className="px-4 py-3 border-t border-ink-900 bg-bad-500/5">
            <p className="text-[11.5px] leading-relaxed text-bad-300 whitespace-pre-wrap">{error}</p>
          </div>
        )}
      </div>

      <div className="flex-shrink-0 flex items-center gap-2 px-4 py-2.5 border-t border-ink-800 bg-ink-850">
        {backedUp && (
          <button className={quietButton} onClick={() => void window.electronAPI.openTemplateBackups()}>
            <FolderOpen className="w-3.5 h-3.5" />
            Open backups
          </button>
        )}
        <span className="flex-1 text-[11px] text-ink-500 truncate">
          {!settled && 'You can come back to this from Settings.'}
        </span>
        <button className={settled ? primaryButton : quietButton} onClick={() => void close()}>
          {settled ? <CheckCircle className="w-3.5 h-3.5" /> : <ArchiveRestore className="w-3.5 h-3.5" />}
          {settled ? 'Done' : 'Decide later'}
        </button>
      </div>
    </ModalShell>
  );
});
