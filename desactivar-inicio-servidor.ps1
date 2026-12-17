param([string]$ProjectRoot = $PSScriptRoot)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Ejecuta este desactivador como Administrador.'
}

$project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
$taskName = 'Boveda-NTZ Docker'
$settingsStore = Join-Path $env:APPDATA 'Docker\settings-store.json'
$statePath = Join-Path $env:ProgramData 'SIGADN\server-startup-state.json'

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Output 'Tarea Boveda-NTZ Docker desactivada/eliminada.'
} else { Write-Output 'La tarea Boveda-NTZ Docker no estaba registrada.' }

if (Test-Path -LiteralPath $settingsStore -PathType Leaf) {
  $settings = Get-Content -LiteralPath $settingsStore -Raw | ConvertFrom-Json
  if ($settings.PSObject.Properties['AutoStart']) {
    $settings.AutoStart = $false
    [IO.File]::WriteAllText($settingsStore, ($settings | ConvertTo-Json -Depth 50), [Text.UTF8Encoding]::new($false))
    Write-Output 'Inicio automático de Docker Desktop desactivado para esta cuenta.'
  }
}

if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  $restoreFailed = $false
  foreach ($plan in @($state.powerPlans)) {
    $guid = ([string]$plan.guid).ToLowerInvariant()
    $settingKey = "Registry::HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes\$guid\238c9fa8-0aad-41ed-83f4-97be242c8f20\29f6c1db-86da-48c5-9fdb-f2b67b1f44da"
    try {
      $current = [uint32](Get-ItemProperty -LiteralPath $settingKey -Name ACSettingIndex -ErrorAction Stop).ACSettingIndex
      if ($current -eq 0) {
        & powercfg.exe /setacvalueindex $guid '238c9fa8-0aad-41ed-83f4-97be242c8f20' '29f6c1db-86da-48c5-9fdb-f2b67b1f44da' ([uint32]$plan.previousAcSleepSeconds) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'powercfg no pudo restaurar el valor.' }
        Write-Output ("Suspensión AC restaurada para el plan {0}: {1} segundos." -f $guid, $plan.previousAcSleepSeconds)
      } else {
        Write-Warning ("No se cambió la política del plan {0}: su valor ya no es cero y parece haber sido ajustado manualmente." -f $guid)
      }
    } catch { $restoreFailed = $true; Write-Warning ("No se pudo restaurar el plan {0}: {1}" -f $guid, $_.Exception.Message) }
  }
  $active = & powercfg.exe /getactivescheme 2>&1
  if (($active -join ' ') -match '(?i)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})') {
    & powercfg.exe /setactive $Matches[1] | Out-Null
  }
  if (-not $restoreFailed) { Remove-Item -LiteralPath $statePath -Force }
}

Write-Output 'Los contenedores y los datos no se detuvieron ni se eliminaron. Docker no volverá a iniciarse automáticamente.'
Write-Output 'Para apagar ahora Docker Desktop, hazlo por separado desde su menú cuando no haya trabajo en curso.'
