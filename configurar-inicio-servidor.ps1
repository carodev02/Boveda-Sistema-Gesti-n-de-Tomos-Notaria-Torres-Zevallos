param(
  [string]$ProjectRoot = $PSScriptRoot,
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Ejecuta este configurador como Administrador.'
  }
}

function Get-ActivePowerScheme {
  $output = & powercfg.exe /getactivescheme 2>&1
  if ($LASTEXITCODE -ne 0 -or ($output -join ' ') -notmatch '(?i)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})') {
    throw 'No se pudo identificar el plan de energía activo.'
  }
  return $Matches[1].ToLowerInvariant()
}

function Get-SleepAcTimeout([string]$Scheme) {
  $subgroup = '238c9fa8-0aad-41ed-83f4-97be242c8f20'
  $setting = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da'
  $key = "Registry::HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes\$Scheme\$subgroup\$setting"
  $value = Get-ItemProperty -LiteralPath $key -Name ACSettingIndex -ErrorAction Stop
  return [uint32]$value.ACSettingIndex
}

function Save-State($State, [string]$Path) {
  $directory = Split-Path -Parent $Path
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  $json = $State | ConvertTo-Json -Depth 8
  [IO.File]::WriteAllText($Path, $json, [Text.UTF8Encoding]::new($false))
}

Assert-Administrator
$project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
$launcher = Join-Path $project 'iniciar-servidor-docker.ps1'
$compose = Join-Path $project 'docker-compose.yml'
$envFile = Join-Path $project 'servidor-docker.env'
foreach ($required in @($launcher, $compose, $envFile)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Falta el archivo requerido: $required" }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$settingsStore = Join-Path $env:APPDATA 'Docker\settings-store.json'
if (-not (Test-Path -LiteralPath $settingsStore -PathType Leaf)) {
  throw 'Docker Desktop aún no tiene configuración para esta cuenta. Inicialízalo una vez y vuelve a ejecutar este configurador.'
}
$statePath = Join-Path $env:ProgramData 'SIGADN\server-startup-state.json'
$state = $null
if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  if ([string]$state.projectRoot -ne $project) { throw "El inicio ya está configurado para otra ruta: $($state.projectRoot)" }
} else {
  $scheme = Get-ActivePowerScheme
  $state = [pscustomobject]@{
    version = 1
    projectRoot = $project
    powerPlans = @([pscustomobject]@{ guid = $scheme; previousAcSleepSeconds = (Get-SleepAcTimeout $scheme) })
    configuredAt = (Get-Date).ToString('o')
  }
  Save-State $state $statePath
}

# Habilita solo el inicio de Docker al iniciar sesión; no inicia Boveda-NTZ.
$dockerSettings = Get-Content -LiteralPath $settingsStore -Raw | ConvertFrom-Json
$dockerAutoStartChanged = -not $dockerSettings.PSObject.Properties['AutoStart'] -or $dockerSettings.AutoStart -ne $true
if ($dockerAutoStartChanged) {
  $settingsBackup = "$settingsStore.sigadn-backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -LiteralPath $settingsStore -Destination $settingsBackup -ErrorAction Stop
  if ($dockerSettings.PSObject.Properties['AutoStart']) { $dockerSettings.AutoStart = $true }
  else { $dockerSettings | Add-Member -NotePropertyName AutoStart -NotePropertyValue $true }
  [IO.File]::WriteAllText($settingsStore, ($dockerSettings | ConvertTo-Json -Depth 50), [Text.UTF8Encoding]::new($false))
}

# Solo evita suspensión con alimentación AC; no cambia el tiempo de apagado de pantalla.
$activeScheme = Get-ActivePowerScheme
if (-not @($state.powerPlans | Where-Object { [string]$_.guid -eq $activeScheme }).Count) {
  $state.powerPlans = @($state.powerPlans) + @([pscustomobject]@{ guid = $activeScheme; previousAcSleepSeconds = (Get-SleepAcTimeout $activeScheme) })
  Save-State $state $statePath
}
& powercfg.exe /setacvalueindex $activeScheme '238c9fa8-0aad-41ed-83f4-97be242c8f20' '29f6c1db-86da-48c5-9fdb-f2b67b1f44da' 0 | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'No se pudo desactivar la suspensión mientras la PC está conectada a corriente.' }
& powercfg.exe /setactive $activeScheme | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'No se pudo aplicar el plan de energía.' }

# Reemplaza la tarea con el mismo nombre en vez de registrar una copia paralela.
$arguments = "-WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$launcher`" -ProjectRoot `"$project`""
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments -WorkingDirectory $project
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name -RandomDelay (New-TimeSpan -Seconds 15)
$taskSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName 'Boveda-NTZ Docker' -Action $action -Trigger $trigger -Settings $taskSettings -Principal $principal -Description 'Inicia PostgreSQL, API y OCR de SIGADN al iniciar sesión. No abre la interfaz SIGADN.' -Force | Out-Null
$task = Get-ScheduledTask -TaskName 'Boveda-NTZ Docker' -ErrorAction Stop
if (-not $task -or $task.State -eq 'Disabled') { throw 'La tarea Boveda-NTZ Docker no quedó habilitada.' }

Write-Host 'Inicio de servidor configurado para la próxima sesión de Windows.' -ForegroundColor Green
Write-Host 'La tarea existente Boveda-NTZ Docker fue actualizada; no se creó otra tarea.'
Write-Host 'No se inicia SIGADN. La pantalla puede apagarse; la PC no suspenderá con alimentación AC.'
Write-Host "Registro de inicio: $(Join-Path $project 'backend\logs\docker-server.log')"
if (-not $NonInteractive) { Read-Host 'Presiona Enter para cerrar' }
