// electron/pythonEnv/repair.ts
//
// What launch does to an existing environment before the app uses it: pip
// that runs, the VSScript config on Linux, the VapourSynth core at its pin,
// the plugin compatibility fixes, and the packages this release asks for -
// by the lock when there is one (lockReconcile.ts), by the requirement list
// otherwise. Split out of dependencyManager.ts.

import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from '../logger';
import { pipInstall, QUICK_PIP_NETWORK_ARGS, runPython, throwIfFailed, withPipLock, withPipTemp } from '../pip';
import { environmentPythonVersion, lockForEnvironment } from './version';
import { applyChanges, parseLock, planReconcile, reconcileIndexArgs, stagingWheelArgs, torchClosure, unbuiltArchives } from '../lockReconcile';
import {
  PATHS,
  PYPI_EXTRA_INDEX_ARGS,
  VAPOURSYNTH_PIP_SPEC,
  VAPOURSYNTH_VERSION,
} from '../constants';
import { readInstalledProjects, unmetRequirements } from '../launchRequirements';
import { getNoDepsPackages, getPypiPackages, getTorchInstall } from '../vendorPackages';
import { configManager } from '../configManager';
import { applyPluginCompatibilityFixes } from '../legacyCleanup';
import { findProjectsNeedingNewerCore, isNewerThanPin, readInstalledVapourSynthVersion } from '../vapoursynthPin';
import { readLedger, writeLedger, type UpdateReportDraft } from '../installLedger';
import type { SetupReporter } from '../setupReporter';
import { configureVapourSynthForVenv, ensurePipWorks, vapourSynthConfigMentionsVenv } from './provision';
import { HOST_CAPABILITIES } from '../platform/host';
import { describeChangedPackages, heldVapourSynthVersion, keptPackages, packageVersions } from './keptPackages';
import { releaseSegments } from '../vapoursynthCore';

/**
 * Reinstalls the VapourSynth core at the pin when a newer one is found.
 *
 * Only NEWER is corrected. Older installs are the ones the `--upgrade` in
 * setup already moves forward, and a core below the pin at least predates
 * the ABI break the pin is guarding; a core above it is unverified ground.
 * Plugins whose metadata needs a newer core go along with it, so they are
 * stepped down too (findProjectsNeedingNewerCore).
 *
 * Non-fatal: a failed reinstall (offline, index down) logs and lets the app
 * start on the core that is there rather than trapping it on the setup
 * screen, and the check runs again next launch.
 *
 * Skipped while the user keeps the packages they changed: a newer core, and
 * plugins that need one, are then there on purpose.
 */
async function enforceVapourSynthPin(reporter: SetupReporter): Promise<void> {
  let installed: string | null;
  try {
    installed = await readInstalledVapourSynthVersion(PATHS.SITE_PACKAGES);
  } catch (error) {
    logger.error('Could not read the installed VapourSynth version:', error);
    return;
  }

  if (!installed) {
    logger.dependency('VapourSynth version: unknown (no dist-info) — leaving it alone');
    return;
  }

  logger.dependency(`VapourSynth version: ${installed} (pinned to ${VAPOURSYNTH_VERSION})`);
  if (configManager.getKeepChangedPackages()) return;
  const coreTooNew = isNewerThanPin(installed);
  // Checked even when the core is on the pin: a launch from before this
  // check put the core back and left these plugins broken on it.
  const dependents = await findProjectsNeedingNewerCore(PATHS.SITE_PACKAGES).catch((error) => {
    logger.error('Could not read plugin requirements on the VapourSynth core:', error);
    return [] as string[];
  });
  if (!coreTooNew && dependents.length === 0) {
    return;
  }

  const message = coreTooNew
    ? `Reinstalling VapourSynth ${VAPOURSYNTH_VERSION} (found ${installed})...`
    : `Matching plugins to VapourSynth ${VAPOURSYNTH_VERSION}: ${dependents.join(', ')}...`;
  logger.dependency(message);
  if (dependents.length > 0) {
    logger.dependency(`Plugins that need a newer VapourSynth: ${dependents.join(', ')}`);
  }
  reporter.progress({
    type: 'python-setup',
    component: 'VapourSynth',
    progress: 50,
    message,
  });

  const step = `Reinstalling VapourSynth ${VAPOURSYNTH_VERSION}`;
  // `==` is not satisfied by a newer core, so pip uninstalls it and
  // installs the pin, no --force-reinstall needed. Each dependent named
  // beside it is no longer satisfied by its installed release under that
  // pin, so pip steps it down to one that is; nothing else moves.
  const pinBack = async (projects: string[]) => throwIfFailed(await pipInstall([VAPOURSYNTH_PIP_SPEC, ...projects], {
    step,
    // The plugin phase installs from these too, so a dependent may live there.
    extraArgs: projects.length > 0 ? PYPI_EXTRA_INDEX_ARGS : [],
  }), step);

  try {
    await pinBack(dependents);
    logger.dependency(`VapourSynth pinned back to ${VAPOURSYNTH_VERSION}` +
      (dependents.length > 0 ? ` with ${dependents.join(', ')}` : ''));
  } catch (error) {
    logger.error(`Failed to pin VapourSynth back to ${VAPOURSYNTH_VERSION}` +
      (dependents.length > 0 ? ` with ${dependents.join(', ')}` : '') + ':', error);
    // A dependent with no release that works on the pin fails the whole
    // resolve; the core on its own is still worth putting back.
    if (coreTooNew && dependents.length > 0) {
      try {
        await pinBack([]);
        logger.dependency(`VapourSynth pinned back to ${VAPOURSYNTH_VERSION} (plugins left as they were)`);
      } catch (coreError) {
        logger.error(`Failed to pin VapourSynth back to ${VAPOURSYNTH_VERSION}:`, coreError);
      }
    }
  }
}

/**
 * Brings an existing environment up to the package list this release asks
 * for - see launchRequirements.ts. An update keeps data\, so this is the only
 * way a package added or raised in a release reaches anyone who updated.
 *
 * Only for an install whose plugin phase ran, and against the vendor that
 * phase installed for, so launch never starts a plugin install nobody asked
 * for or switches an install's GPU flavour. The core is left to its own pin.
 *
 * No --upgrade: only the unmet specs move, and anything already satisfying
 * them stays put. The core pin rides along so no dependency can drag
 * VapourSynth past it. Non-fatal: a failure logs, the app starts, and the
 * attempt waits a day before running again, so an offline machine is not
 * held up by pip on every launch.
 */
async function ensurePackageRequirements(reporter: SetupReporter, report: UpdateReportDraft): Promise<void> {
  const vendor = configManager.getPluginsGpuVendor();
  const sitePackages = PATHS.SITE_PACKAGES;
  const installed = await readInstalledProjects(sitePackages);
  if (!vendor || !installed.has('vsjetpack')) return;

  // Markers in the package list are evaluated against the environment's own
  // Python: the embedded runtime on Windows, the host's on Linux.
  const pythonVersion = environmentPythonVersion(sitePackages);
  // With the user's own versions kept, only what is missing is installed.
  const keep = configManager.getKeepChangedPackages();
  const mayMove = (project: string) => !keep || !installed.has(project);
  const unmet = unmetRequirements(installed, getPypiPackages(vendor), pythonVersion)
    .filter(requirement => requirement.project !== 'vapoursynth' && mayMove(requirement.project));
  // Installed separately with --no-deps, as the plugin phase does.
  const unmetNoDeps = unmetRequirements(installed, getNoDepsPackages(vendor), pythonVersion)
    .filter(requirement => mayMove(requirement.project));
  if (unmet.length === 0 && unmetNoDeps.length === 0) return;

  const resolvedSpecs = unmet.map(requirement => requirement.spec);
  const noDepsSpecs = unmetNoDeps.map(requirement => requirement.spec);
  const specs = [...resolvedSpecs, ...noDepsSpecs];
  const ledger = await readLedger();
  const lastFailure = ledger.packageFailure;
  if (lastFailure && Date.now() - Date.parse(lastFailure.at) < 24 * 60 * 60 * 1000
    && specs.every(spec => lastFailure.specs.includes(spec))) {
    logger.dependency(`Not retrying ${specs.join(', ')} yet: the last attempt failed at ${lastFailure.at}`);
    return;
  }

  const message = `Installing packages this version needs: ${specs.join(', ')}...`;
  logger.dependency(message);
  reporter.progress({
    type: 'python-setup',
    component: 'Python packages',
    progress: 50,
    message,
  });

  const step = 'Installing packages this version needs';
  const install = async (extraArgs: string[], packages: string[]) => throwIfFailed(await pipInstall(packages, {
    step,
    networkArgs: QUICK_PIP_NETWORK_ARGS,
    extraArgs: [...PYPI_EXTRA_INDEX_ARGS, ...extraArgs],
  }), step);

  try {
    if (resolvedSpecs.length > 0) {
      await install([], [`vapoursynth==${await heldVapourSynthVersion()}`, ...resolvedSpecs]);
    }
    if (noDepsSpecs.length > 0) {
      await install(['--no-deps'], noDepsSpecs);
    }
    report.packagesInstalled.push(...specs);
    delete ledger.packageFailure;
    logger.dependency(`Installed ${specs.join(', ')}`);
  } catch (error) {
    ledger.packageFailure = { at: new Date().toISOString(), specs };
    logger.error(`Failed to install ${specs.join(', ')} (will retry in a day):`, error);
  }
  await writeLedger(ledger);
}

/**
 * Moves the environment to this release's lock (see lockReconcile.ts).
 * Returns false when there is no lock to go by, so the caller falls back.
 * Non-fatal, and backs off for a day after a failure, like the check it
 * replaces.
 */
async function reconcileWithLock(reporter: SetupReporter, report: UpdateReportDraft): Promise<boolean> {
  const vendor = configManager.getPluginsGpuVendor();
  const sitePackages = PATHS.SITE_PACKAGES;
  const installed = await readInstalledProjects(sitePackages);
  if (!vendor || !installed.has('vsjetpack')) return false;

  const { lockFile } = lockForEnvironment(vendor, sitePackages);
  if (!lockFile) return false;

  const lock = parseLock(await fs.readFile(lockFile, 'utf8'));
  const kept = await keptPackages();
  if (kept.size > 0) {
    logger.dependency(`Keeping the package versions the user changed: ${describeChangedPackages((await packageVersions()).changed)}`);
  }
  const changes = planReconcile(lock, installed, new Set([...await torchClosure(sitePackages, installed), ...kept]));
  const ledger = await readLedger();
  // What launch leaves in place is what a version the user changes later is
  // told apart from (keptPackages.ts).
  const placed = Object.fromEntries(lock);
  if (changes.length === 0) {
    if (JSON.stringify(ledger.packageVersions) !== JSON.stringify(placed)) await writeLedger({ ...ledger, packageVersions: placed });
    return true;
  }

  const specs = changes.map(change => `${change.name}==${change.to}`);
  const lastFailure = ledger.packageFailure;
  if (lastFailure && Date.now() - Date.parse(lastFailure.at) < 24 * 60 * 60 * 1000
    && specs.every(spec => lastFailure.specs.includes(spec))) {
    logger.dependency(`Not retrying ${specs.join(', ')} yet: the last attempt failed at ${lastFailure.at}`);
    return true;
  }

  const described = changes.map(c => `${c.name} ${c.from ?? '(new)'} -> ${c.to}`).join(', ');
  logger.dependency(`Bringing packages to this version's set (${path.basename(lockFile)}): ${described}`);
  reporter.progress({
    type: 'python-setup',
    component: 'Python packages',
    progress: 50,
    message: `Updating ${changes.length} Python package${changes.length === 1 ? '' : 's'} for this version...`,
  });

  const step = 'Updating packages to this version\'s set';
  const indexArgs = reconcileIndexArgs(PYPI_EXTRA_INDEX_ARGS, getTorchInstall(vendor).extraArgs);
  const outcome = await withPipLock(() => applyChanges(changes, path.join(PATHS.APP_DATA, 'pip-staging'), {
    download: async (pins, dir) => {
      throwIfFailed(await withPipTemp(tempDir => runPython(
        stagingWheelArgs(pins, dir, PATHS.PIP_CACHE, [...QUICK_PIP_NETWORK_ARGS, ...indexArgs]),
        { step, tempDir, logLines: true },
      )), step);
      // Stage 2 is offline and cannot build anything; stop here, before
      // anything is touched, if pip left something other than a wheel.
      const unbuilt = await unbuiltArchives(dir);
      if (unbuilt.length > 0) throw new Error(`Not built into wheels: ${unbuilt.join(', ')}`);
    },
    installFromStaging: async (pins, dir) => {
      throwIfFailed(await pipInstall(pins, {
        step, shortPrefix: true, networkArgs: [], extraArgs: ['--no-index', '--find-links', dir, '--no-deps'],
      }), step);
    },
    reinstall: async (pins) => {
      throwIfFailed(await pipInstall(pins, {
        step: 'Restoring the previous packages', shortPrefix: true, networkArgs: QUICK_PIP_NETWORK_ARGS, extraArgs: [...indexArgs, '--no-deps'],
      }), 'Restoring the previous packages');
    },
    smokeCheck: async () => {
      const check = await runPython(['-c', 'import vapoursynth; print(vapoursynth.core.core_version.release_major)'], { step: 'Checking VapourSynth' });
      const expected = kept.has('vapoursynth') ? String(releaseSegments(installed.get('vapoursynth')!)?.[0]) : VAPOURSYNTH_VERSION;
      if (!check.ok || check.stdout.trim() !== expected) {
        throw new Error(`VapourSynth did not load after the update (${check.stdout.trim() || check.stderr.trim().split('\n').pop() || 'no output'})`);
      }
    },
  }), { label: step });

  if (outcome.status === 'applied') {
    report.packagesInstalled.push(...specs);
    delete ledger.packageFailure;
    ledger.packageVersions = placed;
    logger.dependency(`Packages now match ${path.basename(lockFile)}${kept.size > 0 ? ', except the ones kept' : ''}`);
    // A reinstalled plugin package brings back any file the fixes remove.
    await applyPluginCompatibilityFixes(vendor).catch((error) =>
      logger.warn('Plugin compatibility fixes failed after the package update:', error));
  } else if (outcome.status === 'failed') {
    ledger.packageFailure = { at: new Date().toISOString(), specs };
    logger.error(`Updating packages failed at the ${outcome.stage} stage (${outcome.rolledBack ? 'previous versions restored' : 'previous versions NOT restored'}; will retry in a day):`, outcome.error);
  }
  await writeLedger(ledger);
  return true;
}

/**
 * The launch repairs that run pip, pip itself first because the steps
 * after it need it.
 */
export async function repairEnvironment(reporter: SetupReporter, report: UpdateReportDraft): Promise<void> {
  await ensurePipWorks(reporter);
  // Installs from before the setup step existed have no VSScript config
  // on Linux; writing it is one Python start, so only when it is absent.
  if (HOST_CAPABILITIES.pythonVenv && !await vapourSynthConfigMentionsVenv()) {
    await configureVapourSynthForVenv();
  }
  await enforceVapourSynthPin(reporter);
  // The post-install plugin fixes, at launch too, so a fix added in a
  // release reaches installs that do not reinstall. Only with the vendor
  // the plugin phase recorded: the fixes decide which ort build to keep.
  const fixVendor = configManager.getPluginsGpuVendor();
  if (fixVendor) {
    await applyPluginCompatibilityFixes(fixVendor).catch((error) =>
      logger.warn('Plugin compatibility fixes failed at launch:', error));
  }
  // The lock for this environment when the release ships one; the
  // per-package requirement check for a Python no lock was made for.
  if (!await reconcileWithLock(reporter, report)) {
    await ensurePackageRequirements(reporter, report);
  }
}
