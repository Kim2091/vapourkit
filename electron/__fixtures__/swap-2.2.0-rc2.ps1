param(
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
