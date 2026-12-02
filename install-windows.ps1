$ErrorActionPreference = "Stop"

Write-Host "=== Paseo Fallback & Auto-Failover Setup (Windows) ===" -ForegroundColor Cyan

# 1. Check prerequisites
if (-not (Get-Command paseo -ErrorAction SilentlyContinue)) {
  throw "paseo CLI not found on PATH. Please install Paseo first."
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
  throw "npm.cmd not found on PATH. Please install Node.js first."
}

$kitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$paseoHome = if ($env:PASEO_HOME) { $env:PASEO_HOME } else { Join-Path $env:USERPROFILE ".paseo" }
$targetConfig = Join-Path $paseoHome "config.json"
$pluginInstallDir = Join-Path $env:USERPROFILE ".paseo-plugins\paseo-orchestrator-failover"

# 2. Backup existing config.json
if (-not (Test-Path $paseoHome)) {
  New-Item -ItemType Directory -Force $paseoHome | Out-Null
}
if (Test-Path $targetConfig) {
  $ts = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupPath = "$targetConfig.bak-$ts"
  Copy-Item -Force $targetConfig $backupPath
  Write-Host "[1/5] Backed up existing config.json -> $backupPath" -ForegroundColor Yellow
}

# 3. Copy portable config.json
Copy-Item -Force (Join-Path $kitRoot "config\config.json") $targetConfig
Write-Host "[2/5] Installed config.json -> $targetConfig" -ForegroundColor Green

# 4. Copy plugin source, install deps, and typecheck
if (Test-Path $pluginInstallDir) {
  Remove-Item -Recurse -Force $pluginInstallDir
}
New-Item -ItemType Directory -Force (Split-Path -Parent $pluginInstallDir) | Out-Null
Copy-Item -Recurse -Force (Join-Path $kitRoot "plugin\paseo-orchestrator-failover") $pluginInstallDir

Push-Location $pluginInstallDir
try {
  Write-Host "[3/5] Installing plugin dependencies & running typecheck..." -ForegroundColor Cyan
  & npm.cmd install
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
  & npm.cmd run typecheck
  if ($LASTEXITCODE -ne 0) { throw "typecheck failed." }
} finally {
  Pop-Location
}

# 5. Reload Paseo config and install plugin
Write-Host "[4/5] Reloading Paseo daemon config..." -ForegroundColor Cyan
& paseo reload --json

Write-Host "[5/5] Installing & verifying paseo-orchestrator-failover plugin..." -ForegroundColor Cyan
& paseo plugin install $pluginInstallDir
& paseo plugin ls
& paseo plugin logs paseo-orchestrator-failover

Write-Host ""
Write-Host "Setup complete! Open a new 'Neon 오케스트레이터' chat in Paseo to start." -ForegroundColor Green
