// electron/portableSwap.ts
//
// Updating the Windows portable build in place. electron-updater cannot
// replace an unpacked folder, and Windows will not let a running program
// overwrite its own executable or DLLs, so the swap is done by a small
// PowerShell script after Vapourkit exits:
//
//   1. The verified archive is extracted into .vapourkit-update\staging,
//      inside the install folder so every move stays on one volume.
//   2. The script waits for Vapourkit to exit, moves everything in the
//      install folder except data\ (and its own folder) into backup\, and
//      moves the staged files in. A file still locked a moment after exit
//      (antivirus, Explorer) undoes the moves and retries.
//   3. It starts the new version, which writes `confirmed` once its window
//      has loaded (confirmPortableUpdate). If that file does not appear, or
//      the new version exits first, the script removes the new files, puts
//      the backup back and starts the old version, which tells the user.
//   4. On success it deletes backup\ and staging\.
//
// data\ (Python, plugins, models, settings) is never moved, so nothing is
// reinstalled either way. result.json and swap.log stay behind for the next
// launch to read.

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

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
    const parsed = JSON.parse(fs.readFileSync(paths.result, 'utf8').replace(/^﻿/, '')) as Partial<SwapResult>;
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
    const pending = JSON.parse(fs.readFileSync(paths.pending, 'utf8')) as PendingSwap;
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
function Move-Children([string]$from, [string]$to, [string[]]$skip, [System.Collections.ArrayList]$moved) {
  New-Item -ItemType Directory -Force -Path $to | Out-Null
  foreach ($item in @(Get-ChildItem -LiteralPath $from -Force)) {
    if ($skip -contains $item.Name) { continue }
    Move-Item -LiteralPath $item.FullName -Destination (Join-Path $to $item.Name)
    [void]$moved.Add($item.Name)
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

$out = $null
$in = $null
for ($attempt = 1; ; $attempt++) {
  $out = New-Object System.Collections.ArrayList
  $in = New-Object System.Collections.ArrayList
  try {
    Move-Children $InstallDir $backup $keep $out
    Move-Children $StagedRoot $InstallDir @() $in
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
  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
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
