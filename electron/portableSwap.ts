// electron/portableSwap.ts
//
// Updating the Windows portable build in place. electron-updater cannot
// replace an unpacked folder, and Windows will not let a running program
// overwrite its own executable or DLLs, so the swap is done by a small
// PowerShell script after Vapourkit exits:
//
//   1. The verified archive is extracted into .vapourkit-update\staging,
//      inside the install folder so every move stays on one volume.
//   2. The script waits for Vapourkit to exit, moves the app's own files in
//      the install folder into backup\, and moves the staged files in. Which
//      entries are the app's is planned beforehand (planSwap): the ones a
//      Vapourkit build ships, and whatever the new build has a name for.
//      Anything else beside the exe (the user's own folders and files) is
//      left where it is. A file still locked a moment after exit (antivirus,
//      Explorer) undoes the moves and retries.
//   3. It starts the new version, which writes `confirmed` once its window
//      has loaded (confirmPortableUpdate). If that file does not appear, or
//      the new version exits first, the script removes the new files, puts
//      the backup back and starts the old version, which tells the user.
//   4. On success it deletes backup\ and staging\, after renaming back into
//      the install folder anything of the user's that the new build took the
//      name of, and lists what it installed (installed.txt) for the next swap.
//
// data\ (Python, plugins, models, settings) is never moved, so nothing is
// reinstalled either way. result.json and swap.log stay behind for the next
// launch to read.

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { stripBom } from './textFile';
import type { FilesBesideApp } from './ipc/types';

export const SWAP_DIR_NAME = '.vapourkit-update';

export interface SwapPaths {
  installDir: string;
  workDir: string;
  staging: string;
  script: string;
  pending: string;
  confirmed: string;
  result: string;
  log: string;
  /** What the script moves out and keeps (planSwap), as JSON. */
  plan: string;
  /** The entries the last confirmed swap installed, one per line. */
  installed: string;
}

export function swapPaths(installDir: string): SwapPaths {
  const join = path.win32.join;
  const workDir = join(installDir, SWAP_DIR_NAME);
  return {
    installDir,
    workDir,
    staging: join(workDir, 'staging'),
    script: join(workDir, 'swap.ps1'),
    pending: join(workDir, 'pending.json'),
    confirmed: join(workDir, 'confirmed'),
    result: join(workDir, 'result.json'),
    log: join(workDir, 'swap.log'),
    plan: join(workDir, 'plan.json'),
    installed: join(workDir, 'installed.txt'),
  };
}

export interface PendingSwap {
  /** The version being installed */
  version: string;
  /** The version it replaces */
  from: string;
}

export type SwapOutcome = 'updated' | 'rolled-back' | 'failed';

export interface SwapResult {
  outcome: SwapOutcome;
  detail: string;
  version?: string;
}

/**
 * Where the staged app's files are: the archive's root, or its only folder
 * when it wraps everything in one. Null when `exeName` is in neither, so a
 * wrong or broken archive is never swapped in.
 */
export function stagedRoot(
  staging: string,
  exeName: string,
  exists: (file: string) => boolean = fs.existsSync,
  list: (dir: string) => fs.Dirent[] = dir => fs.readdirSync(dir, { withFileTypes: true }),
): string | null {
  const join = path.win32.join;
  if (exists(join(staging, exeName))) return staging;
  const entries = list(staging);
  if (entries.length === 1 && entries[0].isDirectory()) {
    const inner = join(staging, entries[0].name);
    if (exists(join(inner, exeName))) return inner;
  }
  return null;
}

/**
 * The top-level entries of the Windows portable build besides the exe, as
 * electron-builder lays them out for the Electron versions Vapourkit has
 * shipped with (the 7z is win-unpacked). An entry of these names in the
 * install folder is the app's own and is replaced by an update.
 */
export const APP_ENTRIES: readonly string[] = [
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll',
  'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll', 'LICENSE.electron.txt',
  'LICENSES.chromium.html', 'locales', 'resources', 'resources.pak', 'snapshot_blob.bin', 'swiftshader',
  'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
];

/** Entries the swap never touches: the data folder and the swap's own folder. */
const NEVER_MOVED = ['data', SWAP_DIR_NAME];

export interface SwapPlan {
  /** Entries of the install folder that go to backup\ while the new build moves in. */
  moveOut: string[];
  /**
   * Of those, the ones no Vapourkit build put there but the new build has a
   * name for: the user's. Once the swap is confirmed each is moved back
   * into the install folder under `as` instead of being deleted.
   */
  keepAside: { name: string; as: string }[];
}

/**
 * Which entries of the install folder the swap moves out: the app's own
 * (APP_ENTRIES, the exe, and what the last swap installed) and anything the
 * new build has a name for. Everything else (a `models` or `output` folder,
 * finished videos) stays where it is. Windows names are compared without
 * case.
 */
export function planSwap(
  installEntries: readonly string[],
  stagedEntries: readonly string[],
  previouslyInstalled: readonly string[],
  exe: string,
): SwapPlan {
  const key = (name: string) => name.toLowerCase();
  const never = new Set(NEVER_MOVED.map(key));
  const ours = new Set([...APP_ENTRIES, ...previouslyInstalled, exe].map(key));
  const staged = new Set(stagedEntries.map(key));
  const taken = new Set([...installEntries, ...stagedEntries].map(key));
  const moveOut: string[] = [];
  const keepAside: { name: string; as: string }[] = [];
  for (const name of installEntries) {
    const k = key(name);
    if (never.has(k) || (!ours.has(k) && !staged.has(k))) continue;
    moveOut.push(name);
    if (ours.has(k)) continue;
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let as = `${stem} (before update)${ext}`;
    for (let i = 2; taken.has(key(as)); i++) as = `${stem} (before update ${i})${ext}`;
    taken.add(key(as));
    keepAside.push({ name, as });
  }
  return { moveOut, keepAside };
}

/** The entries the last confirmed swap installed; empty when none is recorded. */
export function readInstalledList(paths: Pick<SwapPaths, 'installed'>): string[] {
  try {
    return stripBom(fs.readFileSync(paths.installed, 'utf8'))
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Plans the swap of `stagedRootDir` into the install folder and writes the plan for the script. */
export function writeSwapPlan(paths: SwapPaths, stagedRootDir: string, exe: string): SwapPlan {
  const plan = planSwap(fs.readdirSync(paths.installDir), fs.readdirSync(stagedRootDir), readInstalledList(paths), exe);
  fs.writeFileSync(paths.plan, JSON.stringify(plan), 'utf8');
  return plan;
}

// ---------------------------------------------------------------------------
// Updates started by 2.2.0-RC1 or RC2
//
// Those builds shipped the first swap script. It moves *everything* beside
// the exe except data\ into backup\, and deletes backup\ as soon as the new
// version writes `confirmed`, so the user's own folders and files beside the
// exe (models\, output\, finished videos) went with it. The version updated
// *from* runs the swap, so updating an RC to this build still runs that
// script. This build is the one that starts and confirms, so before it
// confirms it moves the user's entries back out of backup\: the old script
// then deletes only the app's own old files. (2.1.0 and older had no in-app
// update for the portable build; they were replaced by hand.)

/** The work folder with this platform's separators, for the moves below. */
const workDirOf = (installDir: string) => path.join(installDir, SWAP_DIR_NAME);

/**
 * Whether the swap that started this launch is the old script's: there is a
 * backup\ to deal with, and the script that is running reads no plan (the
 * script on disk is the one the version updated from wrote and started).
 */
export function isOldScriptSwap(installDir: string): boolean {
  const workDir = workDirOf(installDir);
  if (!fs.existsSync(path.join(workDir, 'backup'))) return false;
  try {
    return !fs.readFileSync(path.join(workDir, 'swap.ps1'), 'utf8').includes('plan.json');
  } catch {
    // No script to read: only the new script writes a plan before it runs.
    return !fs.existsSync(path.join(workDir, 'plan.json'));
  }
}

export interface OldSwapRescue {
  /** Null when nothing of the user's was in backup\. */
  report: FilesBesideApp | null;
  /**
   * False when something of the user's could not be moved out of backup\ by
   * any means. Confirming would let the old script delete it, so the update
   * is left unconfirmed: the old script then puts everything back as it was.
   */
  safeToConfirm: boolean;
}

/** `name`, or "stem (before update)ext" and so on, whichever is free in `dir`. */
function freeName(dir: string, name: string, exists: (file: string) => boolean): string {
  if (!exists(path.join(dir, name))) return name;
  const plain = name.replace(/ \(before update(?: \d+)?\)(?=\.[^.]*$|$)/, '');
  const dot = plain.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [plain.slice(0, dot), plain.slice(dot)] : [plain, ''];
  for (let i = 1; ; i++) {
    const candidate = `${stem} (before update${i === 1 ? '' : ` ${i}`})${ext}`;
    if (!exists(path.join(dir, candidate))) return candidate;
  }
}

/**
 * `now` as local time, "yyyy-MM-dd HH:mm:ss": what the swap scripts write in
 * swap.log (PowerShell's Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), so the
 * app's lines and the script's read in one order.
 */
export function swapLogTime(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
}

/** `now` as local time for a folder name: yyyy-MM-dd-HH-mm-ss. */
const stamp = (now: Date) => swapLogTime(now).replace(/[ :]/g, '-');

/**
 * Moves the user's own entries out of an old swap's backup\ before this
 * version confirms (see the note above). The app's own old entries (planSwap:
 * APP_ENTRIES, the exe and what a swap installed) stay for the old script to
 * delete. Each of the user's goes back into the install folder under its own
 * name, or as "name (before update)" when the new build has an entry of that
 * name. Nothing is overwritten or deleted. One that cannot be put back goes
 * to .vapourkit-update\kept-<time>\, which the old script does not touch;
 * if even that fails, backup\ itself is renamed to kept-<time>-backup.
 */
export function rescueFromOldSwap(
  installDir: string,
  exe: string,
  log: (message: string) => void,
  now: Date = new Date(),
  fsOps: { rename: (from: string, to: string) => void; exists: (file: string) => boolean } = {
    rename: fs.renameSync,
    exists: fs.existsSync,
  },
): OldSwapRescue {
  const workDir = workDirOf(installDir);
  const backup = path.join(workDir, 'backup');
  const swapLog = path.join(workDir, 'swap.log');
  const note = (message: string) => {
    log(message);
    try {
      fs.appendFileSync(swapLog, `[${swapLogTime(now)}] ${message}\r\n`, 'utf8');
    } catch { /* the app log has it */ }
  };

  let backupEntries: string[];
  let installEntries: string[];
  try {
    backupEntries = fs.readdirSync(backup);
    installEntries = fs.readdirSync(installDir);
  } catch (error) {
    note(`could not look for your files in ${backup}: ${error instanceof Error ? error.message : String(error)}`);
    return { report: null, safeToConfirm: true };
  }
  const installed = readInstalledList({ installed: path.join(workDir, 'installed.txt') });
  // As planSwap sees an install: what the old build had (backup\) against
  // what the new build put in (the install folder now).
  const plan = planSwap(backupEntries, installEntries.filter(name => !NEVER_MOVED.includes(name)), installed, exe);
  const appOwn = new Set(plan.moveOut.filter(name => !plan.keepAside.some(entry => entry.name === name)));
  const renameTo = new Map(plan.keepAside.map(entry => [entry.name, entry.as]));
  const users = backupEntries.filter(name => !appOwn.has(name));

  const report: FilesBesideApp = { folder: installDir, restored: [], renamed: [], kept: [], keptIn: null, backupKeptIn: null };
  if (users.length === 0) {
    note(`old swap: nothing of yours in ${backup}; ${backupEntries.length} entries of the old version left for it to remove`);
    return { report: null, safeToConfirm: true };
  }
  note(`old swap: moving your entries back out of ${backup}: ${users.join(', ')}`);

  const left: string[] = [];
  for (const name of users) {
    const as = freeName(installDir, renameTo.get(name) ?? name, fsOps.exists);
    try {
      fsOps.rename(path.join(backup, name), path.join(installDir, as));
      if (as === name) report.restored.push(name);
      else report.renamed.push({ name, as });
      note(as === name ? `put back ${name}` : `put back ${name} as ${as}`);
    } catch (error) {
      note(`could not put back ${name}: ${error instanceof Error ? error.message : String(error)}`);
      left.push(name);
    }
  }

  const stuck: string[] = [];
  if (left.length > 0) {
    const keptIn = path.join(workDir, `kept-${stamp(now)}`);
    try {
      fs.mkdirSync(keptIn, { recursive: true });
      report.keptIn = keptIn;
    } catch (error) {
      note(`could not make ${keptIn}: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const name of left) {
      try {
        if (!report.keptIn) throw new Error('no folder to keep it in');
        fsOps.rename(path.join(backup, name), path.join(keptIn, name));
        report.kept.push(name);
        note(`kept ${name} in ${keptIn}`);
      } catch (error) {
        note(`could not keep ${name} in ${keptIn}: ${error instanceof Error ? error.message : String(error)}`);
        stuck.push(name);
      }
    }
  }

  if (stuck.length === 0) return { report, safeToConfirm: true };
  // The old script deletes backup\ by that name only: renamed, it survives.
  const backupKeptIn = path.join(workDir, `kept-${stamp(now)}-backup`);
  try {
    fsOps.rename(backup, backupKeptIn);
    report.backupKeptIn = backupKeptIn;
    note(`kept the whole backup folder as ${backupKeptIn}, since ${stuck.join(', ')} could not be moved`);
    return { report, safeToConfirm: true };
  } catch (error) {
    note(`could not keep ${stuck.join(', ')} safe (${error instanceof Error ? error.message : String(error)}); not confirming, so the update is undone and they go back where they were`);
    return { report, safeToConfirm: false };
  }
}

/**
 * At a start with no swap under way: removes what a rolled-back swap left
 * in the swap's own folder. A rollback moves the new version's files back
 * into staging\ (hundreds of MB) and leaves backup\ empty. staging\ is only
 * ever the swap's, and is extracted afresh for the next update; backup\ is
 * removed only when empty, so nothing of the user's can go with it.
 */
export function cleanSwapLeftovers(installDir: string, log: (message: string) => void): void {
  const workDir = workDirOf(installDir);
  if (fs.existsSync(path.join(workDir, 'pending.json'))) return;
  const staging = path.join(workDir, 'staging');
  if (fs.existsSync(staging)) {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
      log(`Removed the update files a rolled-back update left in ${staging}`);
    } catch (error) {
      log(`Could not remove ${staging}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const backup = path.join(workDir, 'backup');
  try {
    if (fs.readdirSync(backup).length === 0) fs.rmdirSync(backup);
  } catch { /* none, or not empty: left alone */ }
}

/** Arguments for powershell.exe to run the swap script. */
export function swapScriptArgs(paths: SwapPaths, options: { stagedRoot: string; exe: string; waitPid: number; confirmSeconds?: number }): string[] {
  return [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', paths.script,
    '-InstallDir', paths.installDir,
    '-WorkDir', paths.workDir,
    '-StagedRoot', options.stagedRoot,
    '-Exe', options.exe,
    '-WaitPid', String(options.waitPid),
    '-ConfirmSeconds', String(options.confirmSeconds ?? 120),
  ];
}

/** Reads and removes a finished swap's result; null when there is none. */
export function takeSwapResult(paths: SwapPaths): SwapResult | null {
  if (fs.existsSync(paths.pending) || !fs.existsSync(paths.result)) return null;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(paths.result, 'utf8'))) as Partial<SwapResult>;
    fs.rmSync(paths.result, { force: true });
    if (parsed.outcome === 'updated' || parsed.outcome === 'rolled-back' || parsed.outcome === 'failed') {
      return { outcome: parsed.outcome, detail: String(parsed.detail ?? ''), version: parsed.version };
    }
  } catch {
    fs.rmSync(paths.result, { force: true });
  }
  return null;
}

/** The swap in progress for `version`, if this launch is the one it started. */
export function pendingSwapFor(paths: SwapPaths, version: string): PendingSwap | null {
  try {
    const pending = JSON.parse(stripBom(fs.readFileSync(paths.pending, 'utf8'))) as PendingSwap;
    return pending.version === version ? pending : null;
  } catch {
    return null;
  }
}

/** Starts the swap script, detached so it outlives this process. */
export function startSwap(paths: SwapPaths, args: string[]): void {
  const child = spawn('powershell.exe', args, {
    cwd: paths.workDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

/**
 * The swap script. PowerShell 5.1 (every supported Windows has it); no
 * modules. Its moves are all within the install folder's volume.
 */
export const SWAP_SCRIPT = String.raw`param(
  [Parameter(Mandatory = $true)] [string]$InstallDir,
  [Parameter(Mandatory = $true)] [string]$WorkDir,
  [Parameter(Mandatory = $true)] [string]$StagedRoot,
  [Parameter(Mandatory = $true)] [string]$Exe,
  [int]$WaitPid = 0,
  [int]$ConfirmSeconds = 120
)
$ErrorActionPreference = 'Stop'
$backup = Join-Path $WorkDir 'backup'
$confirm = Join-Path $WorkDir 'confirmed'
$pending = Join-Path $WorkDir 'pending.json'
$resultFile = Join-Path $WorkDir 'result.json'
$logFile = Join-Path $WorkDir 'swap.log'
$planFile = Join-Path $WorkDir 'plan.json'
$installedFile = Join-Path $WorkDir 'installed.txt'
$keep = @('data', (Split-Path -Leaf $WorkDir))
$version = ''
try { $version = (Get-Content -LiteralPath $pending -Raw | ConvertFrom-Json).version } catch { }

function Log([string]$message) {
  Add-Content -LiteralPath $logFile -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
}
function Finish([string]$outcome, [string]$detail) {
  Log "$outcome $detail"
  @{ outcome = $outcome; detail = $detail; version = $version } | ConvertTo-Json | Set-Content -LiteralPath $resultFile -Encoding UTF8
  Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
}
# Moves the named entries of $from (all of them when $names is $null) into $to.
function Move-Children([string]$from, [string]$to, $names, [System.Collections.ArrayList]$moved) {
  New-Item -ItemType Directory -Force -Path $to | Out-Null
  if ($null -eq $names) { $names = @(Get-ChildItem -LiteralPath $from -Force | ForEach-Object { $_.Name }) }
  foreach ($name in @($names)) {
    if ($keep -contains $name) { continue }
    $source = Join-Path $from $name
    if (-not (Test-Path -LiteralPath $source)) { continue }
    Move-Item -LiteralPath $source -Destination (Join-Path $to $name)
    [void]$moved.Add($name)
  }
}
# Best effort, newest first: each name goes back where it came from.
function Undo-Moves([System.Collections.ArrayList]$names, [string]$from, [string]$to) {
  for ($i = $names.Count - 1; $i -ge 0; $i--) {
    $name = $names[$i]
    for ($try = 1; $try -le 10; $try++) {
      try {
        if (Test-Path -LiteralPath (Join-Path $from $name)) {
          Move-Item -LiteralPath (Join-Path $from $name) -Destination (Join-Path $to $name) -Force
        }
        break
      } catch {
        if ($try -eq 10) { Log "could not move $name back: $_" } else { Start-Sleep -Seconds 1 }
      }
    }
  }
}
# Reading Handle straight away keeps ExitCode readable after the process exits.
function Start-App {
  $process = Start-Process -FilePath (Join-Path $InstallDir $Exe) -WorkingDirectory $InstallDir -PassThru
  $null = $process.Handle
  $process
}

Log "swap to $version starting"
if ($WaitPid -gt 0) {
  try { Wait-Process -Id $WaitPid -Timeout 120 -ErrorAction Stop } catch { }
}
# Only the app's own entries move out (planSwap); the user's stay put.
try {
  $plan = Get-Content -LiteralPath $planFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $moveOut = @($plan.moveOut)
  $keepAside = @($plan.keepAside)
} catch {
  Finish 'failed' "The update plan could not be read: $_"
  Start-App | Out-Null
  exit 1
}

$out = $null
$in = $null
$backupHeld = $false
for ($attempt = 1; ; $attempt++) {
  $out = New-Object System.Collections.ArrayList
  $in = New-Object System.Collections.ArrayList
  try {
    Move-Children $InstallDir $backup $moveOut $out
    Move-Children $StagedRoot $InstallDir $null $in
    break
  } catch {
    Log "swap attempt $attempt failed: $_"
    Undo-Moves $in $InstallDir $StagedRoot
    Undo-Moves $out $backup $InstallDir
    if ($attempt -ge 5) {
      Finish 'failed' "Files in the Vapourkit folder stayed in use: $_"
      Start-App | Out-Null
      exit 1
    }
    Start-Sleep -Seconds 3
  }
}

Remove-Item -LiteralPath $confirm -Force -ErrorAction SilentlyContinue
$app = Start-App
$deadline = (Get-Date).AddSeconds($ConfirmSeconds)
while (-not (Test-Path -LiteralPath $confirm) -and -not $app.HasExited -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
}

if (Test-Path -LiteralPath $confirm) {
  Remove-Item -LiteralPath $confirm -Force -ErrorAction SilentlyContinue
  # The user's own entries that the new build took the name of go back beside it, renamed.
  foreach ($entry in $keepAside) {
    if (-not $entry -or -not $entry.name) { continue }
    $kept = Join-Path $backup $entry.name
    if (-not (Test-Path -LiteralPath $kept)) { continue }
    try {
      Move-Item -LiteralPath $kept -Destination (Join-Path $InstallDir $entry.as)
      Log "kept $($entry.name) as $($entry.as)"
    } catch {
      Log "could not keep $($entry.name) (left in $backup): $_"
      $backupHeld = $true
    }
  }
  if (-not $backupHeld) { Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue }
  try { $in | Set-Content -LiteralPath $installedFile -Encoding UTF8 } catch { Log "could not list the installed files: $_" }
  Remove-Item -LiteralPath (Join-Path $WorkDir 'staging') -Recurse -Force -ErrorAction SilentlyContinue
  Finish 'updated' ''
  exit 0
}

if ($app.HasExited) {
  $why = "the new version closed (exit code $($app.ExitCode)) before it finished starting"
} else {
  $why = "the new version did not finish starting within $ConfirmSeconds seconds"
  & taskkill.exe /PID $app.Id /T /F 2>&1 | Out-Null
  try { Wait-Process -Id $app.Id -Timeout 30 -ErrorAction Stop } catch { }
}
Log "rolling back: $why"
Undo-Moves $in $InstallDir $StagedRoot
Undo-Moves $out $backup $InstallDir
Finish 'rolled-back' $why
Start-App | Out-Null
exit 2
`;
