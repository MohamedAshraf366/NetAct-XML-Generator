<#
.SYNOPSIS
  Stops the NetAct local engine started by start-engine.ps1.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$dataDir = if ($env:NETACT_ENGINE_HOME) { $env:NETACT_ENGINE_HOME } else { Join-Path $env:LOCALAPPDATA "NetActEngine" }
$pidFile = Join-Path $dataDir "engine.pid"

if (-not (Test-Path $pidFile)) {
  Write-Host "No engine.pid found in $dataDir - nothing to stop."
  exit 0
}
$pidText = Get-Content $pidFile | Select-Object -First 1
if ($pidText -notmatch '^\d+$') {
  Write-Warning "engine.pid does not contain a process id; leaving it in place."
  exit 1
}
$proc = Get-Process -Id ([int]$pidText) -ErrorAction SilentlyContinue
if (-not $proc) {
  Write-Host "Engine process $pidText is not running; removing stale pid file."
  Remove-Item $pidFile -Force
  exit 0
}
Stop-Process -Id $proc.Id -Force
Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
Write-Host "netact-engine (PID $($proc.Id)) stopped."
