param(
  [Parameter(Mandatory = $true)][string]$ProjectRoot,
  [int]$DockerTimeoutSeconds = 240,
  [int]$ServiceTimeoutSeconds = 360
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
$dockerEnv = Join-Path $project 'servidor-docker.env'
$composeFile = Join-Path $project 'docker-compose.yml'
$logDirectory = Join-Path $project 'backend\logs'
$logFile = Join-Path $logDirectory 'docker-server.log'
$healthUri = 'http://127.0.0.1:4000/api/health/ready'
$mutex = [Threading.Mutex]::new($false, 'Local\Boveda-NTZ-Docker-Startup')
$ownsMutex = $false

New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
function Write-StartupLog([string]$Message) {
  if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 5MB) {
    $archive = Join-Path $logDirectory ("docker-server-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Move-Item -LiteralPath $logFile -Destination $archive -ErrorAction Stop
  }
  Add-Content -LiteralPath $logFile -Value ("[{0}] {1}" -f (Get-Date -Format o), $Message) -Encoding UTF8
}
function Test-DockerEngine {
  $null = & docker.exe info --format '{{.ServerVersion}}' 2>$null
  return $LASTEXITCODE -eq 0
}
function Get-ContainerHealth([string]$Name) {
  $result = & docker.exe inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}' $Name 2>$null
  if ($LASTEXITCODE -ne 0) { return 'not-found' }
  return ([string]($result | Select-Object -First 1)).Trim()
}
function Assert-OcrRuntime {
  $python = & docker.exe exec sigadn-api /opt/vision-venv/bin/python --version 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'El runtime Python del OCR no está disponible dentro de la API.' }
  $tesseract = & docker.exe exec sigadn-api /usr/bin/tesseract --version 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'Tesseract no está disponible dentro de la API.' }
  Write-StartupLog ("Runtime OCR disponible: {0}; {1}." -f ([string]($python | Select-Object -First 1)).Trim(), ([string]($tesseract | Select-Object -First 1)).Trim())
}
function Write-FailureDiagnostics {
  $null = & docker.exe compose --env-file $dockerEnv -f $composeFile ps 2>&1 | ForEach-Object { Write-StartupLog ([string]$_) }
  foreach ($name in @('sigadn-postgres', 'sigadn-api')) {
    Write-StartupLog ("Contenedor {0}: {1}" -f $name, (Get-ContainerHealth $name))
  }
}

try {
  $ownsMutex = $mutex.WaitOne(0)
  if (-not $ownsMutex) {
    Write-StartupLog 'Se omitió una ejecución duplicada; ya hay un inicio en curso.'
    exit 0
  }
  if (-not (Test-Path -LiteralPath $dockerEnv -PathType Leaf)) { throw 'No existe servidor-docker.env.' }
  if (-not (Test-Path -LiteralPath $composeFile -PathType Leaf)) { throw 'No existe docker-compose.yml.' }
  if (-not (Get-Command docker.exe -ErrorAction SilentlyContinue)) { throw 'No se encontró docker.exe.' }

  Write-StartupLog 'Inicio solicitado. Esperando el motor Docker.'
  if (-not (Test-DockerEngine)) {
    $desktop = @("$env:ProgramFiles\Docker\Docker\Docker Desktop.exe", "$env:LOCALAPPDATA\Docker\Docker Desktop.exe") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $desktop) { throw 'No se encontró Docker Desktop.' }
    $desktopProcess = Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue
    if (-not $desktopProcess) { Start-Process -FilePath $desktop -WindowStyle Hidden }
    $engineReady = $false
    for ($elapsed = 0; $elapsed -lt $DockerTimeoutSeconds; $elapsed += 3) {
      Start-Sleep -Seconds 3
      if (Test-DockerEngine) { $engineReady = $true; break }
    }
    if (-not $engineReady) { throw "Docker no quedó disponible en $DockerTimeoutSeconds segundos." }
  }
  $version = & docker.exe info --format '{{.ServerVersion}}' 2>$null
  Write-StartupLog "Motor Docker disponible (versión $version)."

  Set-Location -LiteralPath $project
  Write-StartupLog 'Ejecutando docker compose up -d (sin build ni migraciones desde este script).'
  & docker.exe compose --env-file $dockerEnv -f $composeFile up -d *>> $logFile
  if ($LASTEXITCODE -ne 0) { throw "docker compose up -d terminó con código $LASTEXITCODE." }

  $postgresReady = $false
  for ($elapsed = 0; $elapsed -lt $ServiceTimeoutSeconds; $elapsed += 3) {
    if ((Get-ContainerHealth 'sigadn-postgres') -eq 'healthy') { $postgresReady = $true; break }
    Start-Sleep -Seconds 3
  }
  if (-not $postgresReady) { throw "PostgreSQL no quedó saludable en $ServiceTimeoutSeconds segundos." }
  Write-StartupLog 'PostgreSQL saludable.'

  $apiReady = $false
  for ($elapsed = 0; $elapsed -lt $ServiceTimeoutSeconds; $elapsed += 3) {
    try {
      $health = Invoke-RestMethod -Uri $healthUri -TimeoutSec 5
      $apiContainerReady = (Get-ContainerHealth 'sigadn-api') -eq 'healthy'
      if ($apiContainerReady -and $health.status -eq 'ready' -and $health.checks.database -eq 'ok' -and $health.checks.storage -eq 'ok' -and $health.checks.ocrWorker -eq 'ok') {
        $apiReady = $true
        break
      }
    } catch { }
    Start-Sleep -Seconds 3
  }
  if (-not $apiReady) { throw "La API no respondió como ready en $ServiceTimeoutSeconds segundos." }
  Write-StartupLog ("API lista en {0}; base de datos, almacenamiento y recurso OCR reportan ok." -f $healthUri)
  Assert-OcrRuntime
  exit 0
} catch {
  Write-StartupLog ("ERROR: {0}" -f $_.Exception.Message)
  try { Write-FailureDiagnostics } catch { Write-StartupLog ("No se pudieron registrar diagnósticos Docker: {0}" -f $_.Exception.Message) }
  exit 1
} finally {
  if ($ownsMutex) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
