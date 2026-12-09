<#
.SYNOPSIS
  Prints local-engine diagnostics (versions, token file, UnRAR, port, disk).
  Never prints the pairing token value.
#>
[CmdletBinding()]
param([int]$Port = 0)

if ($Port -le 0) {
  $Port = if ($env:NETACT_ENGINE_PORT) { [int]$env:NETACT_ENGINE_PORT } else { 3717 }
}
$dataDir = if ($env:NETACT_ENGINE_HOME) { $env:NETACT_ENGINE_HOME } else { Join-Path $env:LOCALAPPDATA "NetActEngine" }

Write-Host "== OS =="
try { (Get-CimInstance Win32_OperatingSystem).Caption } catch { $env:OS }

Write-Host "`n== Engine executable =="
$exe = $null
foreach ($candidate in @(
  (Join-Path $PSScriptRoot "netact-engine.exe"),
  (Join-Path $PSScriptRoot "..\target\release\netact-engine.exe")
)) {
  if (Test-Path $candidate) { $exe = $candidate; break }
}
if ($exe) {
  Write-Host $exe
  try { & $exe --version } catch { Write-Host "(version probe failed: $($_.Exception.Message))" }
} else {
  Write-Host "not found (build with: cargo build --release in local-engine\\)"
}

Write-Host "`n== Data directory =="
Write-Host $dataDir
$tokenFile = Join-Path $dataDir "token.txt"
if (Test-Path $tokenFile) {
  $len = (Get-Content $tokenFile -Raw).Trim().Length
  Write-Host "token.txt present ($len chars; value hidden - run: netact-engine token)"
} else {
  Write-Host "token.txt not created yet (created automatically on first start)"
}

Write-Host "`n== RAR support (UnRAR) =="
$unrar = Get-Command unrar -ErrorAction SilentlyContinue
if ($unrar) { Write-Host "unrar on PATH: $($unrar.Source)" }
elseif (Test-Path "C:\Program Files\WinRAR\UnRAR.exe") { Write-Host "C:\Program Files\WinRAR\UnRAR.exe" }
elseif (Test-Path "C:\Program Files (x86)\WinRAR\UnRAR.exe") { Write-Host "C:\Program Files (x86)\WinRAR\UnRAR.exe" }
else { Write-Host "not found - .rar inputs will be reported unsupported (install WinRAR or set NETACT_UNRAR_PATH)" }

Write-Host "`n== Java (only needed by the existing JS /fill fallback, not by scan) =="
$java = Get-Command java -ErrorAction SilentlyContinue
if ($java) { $javaVersion = & java -version 2>&1; Write-Host ($javaVersion | Select-Object -First 1) } else { Write-Host "java not on PATH" }

Write-Host "`n== Loopback port $Port =="
$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) { Write-Host "listening (PID $($listener.OwningProcess))" } else { Write-Host "free / engine not running" }

Write-Host "`n== Disk free (data drive) =="
$drive = (Split-Path -Qualifier $dataDir).TrimEnd(":")
try { $free = (Get-PSDrive -Name $drive).Free; Write-Host ("{0:N1} GB free on {1}:" -f ($free / 1GB), $drive) } catch { Write-Host "unknown" }
