param(
  [string]$BaseUrl = $env:BTMS_CAPACITY_BASE_URL,
  [string]$AccountFile = (Join-Path $PSScriptRoot "..\accounts.json"),
  [string]$RampDuration = "60s",
  [string]$HoldDuration = "5m",
  [string]$SocketHoldMs = "600000"
)

$ErrorActionPreference = "Stop"
$stages = @(20,50,100,150,200,250,300,400,500)
$productionHost = "bts-kiot.onrender.com"

if (-not (Get-Command k6 -ErrorAction SilentlyContinue)) {
  throw "k6 is not installed or not on PATH."
}
if (-not $BaseUrl) { throw "BTMS_CAPACITY_BASE_URL / -BaseUrl is required." }
$target = [Uri]$BaseUrl
if ($target.Host.ToLowerInvariant() -eq $productionHost) {
  throw "Production host is permanently blocked."
}
if ($target.Scheme -ne "https") { throw "Remote staging targets must use HTTPS." }
$allowlist = @($env:BTMS_CAPACITY_STAGING_HOSTS -split "," | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
if ($allowlist -notcontains $target.Host.ToLowerInvariant()) {
  throw "Target hostname is not in BTMS_CAPACITY_STAGING_HOSTS."
}
if ($env:BTMS_CAPACITY_CONFIRM_STAGING -ne "YES") {
  throw "Set BTMS_CAPACITY_CONFIRM_STAGING=YES explicitly."
}
if ($env:BTMS_DATABASE_ENVIRONMENT -ne "staging") {
  throw "Set BTMS_DATABASE_ENVIRONMENT=staging explicitly."
}
if ($env:BTMS_STAGING_DB_NAME -ne "bts_staging_db") {
  throw "Set BTMS_STAGING_DB_NAME=bts_staging_db explicitly."
}
if ($env:BTMS_STAGING_MONGODB_HOST -ne "rajvenkadam.hm6bni0.mongodb.net") {
  throw "Set BTMS_STAGING_MONGODB_HOST=rajvenkadam.hm6bni0.mongodb.net explicitly."
}
if (-not (Test-Path $AccountFile)) { throw "Account file not found. It must contain local staging-only accounts." }

$ready = Invoke-RestMethod -Uri "$($target.AbsoluteUri.TrimEnd('/'))/ready" -TimeoutSec 30
if ($ready.status -ne "READY" -or $ready.database -ne "CONNECTED") {
  throw "Backend readiness failed; database or socket cluster is not ready."
}
if ($ready.gpsWorker.syncIntervalMs -ne 35000) {
  Write-Warning "Expected GPS worker interval was not 35000 ms."
}

$reportDir = Join-Path $PSScriptRoot "..\reports"
New-Item -ItemType Directory -Force -Path $reportDir | Out-Null
foreach ($stage in $stages) {
  Write-Host "Running HTTP stage $stage..."
  k6 run `
    --summary-export (Join-Path $reportDir "k6-http-$stage-summary.json") `
    -e BASE_URL=$target.AbsoluteUri.TrimEnd('/') `
    -e ACCOUNT_FILE=$AccountFile `
    -e CLIENTS=$stage `
    -e RAMP_DURATION=$RampDuration `
    -e HOLD_DURATION=$HoldDuration `
    (Join-Path $PSScriptRoot "student-http-capacity.js")
  if ($LASTEXITCODE -ne 0) { throw "HTTP stage $stage failed threshold gates." }

  Write-Host "Running Socket.IO stage $stage..."
  $env:BASE_URL = $target.AbsoluteUri.TrimEnd('/')
  $env:ACCOUNT_FILE = $AccountFile
  $env:CLIENTS = "$stage"
  $env:RAMP_MS = "60000"
  $env:HOLD_MS = $SocketHoldMs
  node (Join-Path $PSScriptRoot "student-socket-capacity.cjs") |
    Tee-Object -FilePath (Join-Path $reportDir "socket-$stage.json")
  if ($LASTEXITCODE -ne 0) { throw "Socket.IO stage $stage failed threshold gates." }
}

Write-Host "All approved stages completed. Review reports in $reportDir"
