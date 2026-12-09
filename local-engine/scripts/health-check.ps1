<#
.SYNOPSIS
  Checks that the local engine is reachable and prints /health + /capabilities.
#>
[CmdletBinding()]
param([int]$Port = 0)

$ErrorActionPreference = "Stop"
if ($Port -le 0) {
  $Port = if ($env:NETACT_ENGINE_PORT) { [int]$env:NETACT_ENGINE_PORT } else { 3717 }
}
$base = "http://127.0.0.1:$Port"
try {
  $health = Invoke-RestMethod "$base/health" -TimeoutSec 5
  $caps = Invoke-RestMethod "$base/capabilities" -TimeoutSec 5
  Write-Host "health:"; $health | ConvertTo-Json -Depth 4
  Write-Host "capabilities:"; $caps | ConvertTo-Json -Depth 6
  exit 0
} catch {
  Write-Error "Engine not reachable at $base : $($_.Exception.Message)`nStart it with start-engine.ps1 (see local-engine\README.md)."
  exit 1
}
