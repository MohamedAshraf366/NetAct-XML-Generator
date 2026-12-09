<#
.SYNOPSIS
  Starts the NetAct local engine (netact-engine serve) in the background.

.DESCRIPTION
  Locates netact-engine.exe next to this script (installed layout) or in
  ..\target\release (development layout), then starts it hidden with logs in
  the engine data directory (%LOCALAPPDATA%\NetActEngine by default, or
  $env:NETACT_ENGINE_HOME).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start-engine.ps1
#>
[CmdletBinding()]
param(
  [string]$EnginePath,
  [int]$Port = 0
)

$ErrorActionPreference = "Stop"

function Resolve-EngineExe([string]$Explicit) {
  $candidates = @()
  if ($Explicit) { $candidates += $Explicit }
  $candidates += (Join-Path $PSScriptRoot "netact-engine.exe")
  $candidates += (Join-Path $PSScriptRoot "..\target\release\netact-engine.exe")
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return (Resolve-Path $candidate).Path }
  }
  return $null
}

$exe = Resolve-EngineExe $EnginePath
if (-not $exe) {
  Write-Error "netact-engine.exe not found. Build it first (cargo build --release in local-engine\) or copy the release exe next to this script, then retry."
  exit 1
}

$dataDir = if ($env:NETACT_ENGINE_HOME) { $env:NETACT_ENGINE_HOME } else { Join-Path $env:LOCALAPPDATA "NetActEngine" }
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$pidFile = Join-Path $dataDir "engine.pid"

if (Test-Path $pidFile) {
  $existing = Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($existing -match '^\d+$' -and (Get-Process -Id ([int]$existing) -ErrorAction SilentlyContinue)) {
    Write-Host "netact-engine is already running (PID $existing)."
    exit 0
  }
}

$args = @("serve")
if ($Port -gt 0) { $args += @("--port", "$Port") }
$proc = Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $dataDir "engine.out.log") `
  -RedirectStandardError (Join-Path $dataDir "engine.err.log")

Start-Sleep -Milliseconds 800
if ($proc.HasExited) {
  Write-Error "netact-engine exited immediately (code $($proc.ExitCode)). See $(Join-Path $dataDir 'engine.err.log')."
  exit 1
}

$effectivePort = if ($Port -gt 0) { $Port } elseif ($env:NETACT_ENGINE_PORT) { $env:NETACT_ENGINE_PORT } else { 3717 }
Write-Host "netact-engine started (PID $($proc.Id)) on http://127.0.0.1:$effectivePort"
Write-Host "Pairing token: run 'netact-engine token' (or read $(Join-Path $dataDir 'token.txt'))"
Write-Host "Logs: $(Join-Path $dataDir 'engine.out.log') / engine.err.log ; stop with stop-engine.ps1"
