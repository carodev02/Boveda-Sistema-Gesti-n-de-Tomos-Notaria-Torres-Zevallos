param([string]$ProjectRoot = $PSScriptRoot)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
$dockerEnv = Join-Path $project 'servidor-docker.env'
$composeFile = Join-Path $project 'docker-compose.yml'
if (-not (Test-Path -LiteralPath $dockerEnv -PathType Leaf)) { throw 'No existe servidor-docker.env.' }
if (-not (Test-Path -LiteralPath $composeFile -PathType Leaf)) { throw 'No existe docker-compose.yml.' }
if (-not (Get-Command docker.exe -ErrorAction SilentlyContinue)) { throw 'No se encontró docker.exe.' }

$null = & docker.exe info --format '{{.ServerVersion}}' 2>$null
if ($LASTEXITCODE -ne 0) { throw 'El motor Docker no está disponible; no se inició.' }
$postgresHealth = & docker.exe inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}' sigadn-postgres 2>$null
if ($LASTEXITCODE -ne 0 -or ([string]($postgresHealth | Select-Object -First 1)).Trim() -ne 'healthy') {
  throw 'PostgreSQL no está saludable. No se ejecutó la comprobación de migraciones.'
}
$apiImage = & docker.exe inspect --format '{{.Config.Image}}' sigadn-api 2>$null
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace([string]$apiImage)) {
  throw 'No se encontró la imagen configurada del backend. No se descargará ni construirá una imagen para esta comprobación.'
}
$null = & docker.exe image inspect --format '{{.Id}}' ([string]$apiImage).Trim() 2>$null
if ($LASTEXITCODE -ne 0) { throw 'La imagen del backend no está disponible localmente. No se descargó ni construyó ninguna imagen.' }

Write-Output 'Consultando solo el estado de las migraciones; no se aplicarán cambios a PostgreSQL.'
& docker.exe compose --env-file $dockerEnv -f $composeFile run --rm --no-deps -T --entrypoint ./node_modules/.bin/prisma api migrate status --schema prisma/schema.prisma
if ($LASTEXITCODE -ne 0) {
  throw "Prisma reportó migraciones pendientes, divergencia o un error de conexión (código $LASTEXITCODE). No se aplicó ninguna migración."
}
