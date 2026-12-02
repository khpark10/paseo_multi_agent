# Windows wrapper. The real installer is install.mjs (shared with macOS / Linux).
# Usage:  powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 [--dry-run] [--yes]
$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js not found on PATH. Install Node.js 18 or newer first: https://nodejs.org" -ForegroundColor Red
  exit 1
}

$kitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
& node (Join-Path $kitRoot "install.mjs") @args
exit $LASTEXITCODE
