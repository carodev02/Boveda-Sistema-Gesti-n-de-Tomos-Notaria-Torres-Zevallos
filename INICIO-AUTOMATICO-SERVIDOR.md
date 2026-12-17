# Inicio automático del servidor SIGADN

## Alcance

Esta configuración inicia Docker Desktop y los contenedores al iniciar sesión en Windows. No configura inicio de sesión automático y no abre la interfaz Bóveda/SIGADN. Con Docker Desktop en Windows, el servidor no queda disponible antes de que un usuario inicie sesión.

La tarea usa el nombre existente `Boveda-NTZ Docker`; volver a configurarla reemplaza esa misma tarea. La tarea ejecuta `docker compose up -d`, espera a que PostgreSQL y la API estén saludables, comprueba el estado OCR expuesto por `/api/health/ready` y verifica que Python y Tesseract respondan dentro del contenedor.

## Aplicar después de aprobar

Desde PowerShell como administrador, en la carpeta del proyecto del servidor:

```powershell
Set-Location 'RUTA-EXISTENTE-DEL-SERVIDOR'
.\configurar-inicio-servidor.ps1 -ProjectRoot (Get-Location).Path
```

El configurador activa `AutoStart` de Docker Desktop para la cuenta actual, registra/actualiza la tarea y desactiva la suspensión únicamente con alimentación AC. No cambia el tiempo de apagado de pantalla. No ejecuta `docker compose`, no reinicia servicios y no abre SIGADN.

El configurador inicial `CONFIGURAR-SERVIDOR-DOCKER.bat` también usa esta misma rutina al preparar un servidor nuevo; no se debe volver a ejecutar sobre producción para aplicar solo el inicio automático porque realiza otras tareas de instalación.

## Comprobar estado

```powershell
.\comprobar-estado-servidor.ps1 -ProjectRoot (Get-Location).Path
```

El estado se registra en `backend\logs\docker-server.log`. Cuando supera 5 MB, se archiva con fecha. La tarea reintenta los errores hasta cinco veces, con un minuto entre intentos.

La comprobación de migraciones es de solo lectura:

```powershell
.\comprobar-migraciones-servidor.ps1 -ProjectRoot (Get-Location).Path
```

Ese comando ejecuta `prisma migrate status`, que compara el historial local con `_prisma_migrations`; no aplica cambios. Usa temporalmente la imagen local del backend y no descarga ni construye una nueva. Si hay migraciones pendientes, divergentes o falta la tabla de historial, detener la actualización y revisar el caso; no ejecutar `migrate deploy`, `migrate reset` ni `db push`.

## Recuperación ante fallos

1. Leer `backend\logs\docker-server.log` y la pestaña **Historial** de la tarea `Boveda-NTZ Docker` en el Programador de tareas.
2. Ejecutar `comprobar-estado-servidor.ps1`. Confirma por separado el motor, PostgreSQL, API, almacenamiento y el indicador OCR.
3. Si Docker no está disponible, comprobar que Docker Desktop esté instalado, que WSL 2 esté activo y que el inicio automático esté habilitado para la cuenta de servidor. La tarea espera hasta cuatro minutos por el motor.
4. Si PostgreSQL no queda saludable o `prisma migrate status` informa diferencias, no intentar reparar con comandos de migración ni borrar/recrear contenedores o volúmenes. Guardar el registro de error y solicitar revisión antes de modificar el servidor.
5. La API debe tener estado Docker `healthy` y devolver `ready` antes de considerar el servidor disponible. Desde una estación se puede consultar la misma ruta de salud usando la URL central ya configurada, sin cambiar IP ni puertos.

La prueba de reinicio requiere una ventana aprobada de mantenimiento: reiniciar la PC central, iniciar sesión manualmente, no abrir Bóveda y comprobar desde una estación que `/api/health/ready` responde `ready`. Esta prueba no se ejecutó durante la preparación.

## Desactivar

Como administrador:

```powershell
.\desactivar-inicio-servidor.ps1 -ProjectRoot (Get-Location).Path
```

Desregistra la tarea, desactiva el inicio automático de Docker Desktop y restaura la política de suspensión AC previa cuando siga con el valor configurado por SIGADN. No detiene Docker, contenedores ni servicios que estén ejecutándose en ese momento; la pantalla conserva su configuración.
