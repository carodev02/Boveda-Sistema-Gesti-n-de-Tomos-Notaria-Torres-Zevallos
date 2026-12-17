param(
  [string]$ProjectRoot = $PSScriptRoot,
  [string]$HealthUri = 'http://127.0.0.1:4000/api/health/ready'
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
$dockerEnv = Join-Path $project 'servidor-docker.env'
$composeFile = Join-Path $project 'docker-compose.yml'
$exitCode = 0

if (-not (Get-Command docker.exe -ErrorAction SilentlyContinue)) { throw 'No se encontró docker.exe.' }
$null = & docker.exe info --format '{{.ServerVersion}}' 2>$null
if ($LASTEXITCODE -ne 0) { throw 'El motor Docker no está disponible.' }

foreach ($name in @('sigadn-postgres', 'sigadn-api')) {
  $health = & docker.exe inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}' $name 2>$null
  if ($LASTEXITCODE -ne 0) { $health = 'not-found'; $exitCode = 1 }
  Write-Output ("{0}: {1}" -f $name, ([string]($health | Select-Object -First 1)).Trim())
}

foreach ($runtime in @(@('Python OCR', '/opt/vision-venv/bin/python', '--version'), @('Tesseract OCR', '/usr/bin/tesseract', '--version'))) {
  $version = & docker.exe exec sigadn-api $runtime[1] $runtime[2] 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output ("{0}: no disponible" -f $runtime[0]); $exitCode = 1 }
  else { Write-Output ("{0}: {1}" -f $runtime[0], ([string]($version | Select-Object -First 1)).Trim()) }
}

try {
  $result = Invoke-RestMethod -Uri $HealthUri -TimeoutSec 5
  Write-Output ("API: {0}; PostgreSQL: {1}; almacenamiento: {2}; OCR: {3}" -f $result.status, $result.checks.database, $result.checks.storage, $result.checks.ocrWorker)
  if ($result.status -ne 'ready' -or $result.checks.database -ne 'ok' -or $result.checks.storage -ne 'ok' -or $result.checks.ocrWorker -ne 'ok') { $exitCode = 1 }
} catch {
  Write-Output ("API no disponible: {0}" -f $_.Exception.Message)
  $exitCode = 1
}

if ((Test-Path -LiteralPath $composeFile -PathType Leaf) -and (Test-Path -LiteralPath $dockerEnv -PathType Leaf)) {
  & docker.exe compose --env-file $dockerEnv -f $composeFile ps
  if ($LASTEXITCODE -ne 0) { $exitCode = 1 }
}
exit $exitCode
