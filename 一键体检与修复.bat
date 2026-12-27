@echo off
setlocal
chcp 65001 >nul
title Antigravity Harness Stats - Doctor and Repair

if not exist "%~dp0scripts\cli\doctor.js" (
    echo.
    echo [Error] Scripts not found in current folder!
    echo Please extract the entire ZIP archive to a local folder before double-clicking this file.
    echo.
    pause
    exit /b 1
)

cd /d "%~dp0"
echo.

set "EXIT_CODE=0"
where node >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    node "%~dp0scripts\cli\doctor.js" --fix %*
    set "EXIT_CODE=%ERRORLEVEL%"
    goto :DONE
)

if exist "%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" (
    set "ELECTRON_RUN_AS_NODE=1"
    "%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" "%~dp0scripts\cli\doctor.js" --fix %*
    set "EXIT_CODE=%ERRORLEVEL%"
    set "ELECTRON_RUN_AS_NODE="
    goto :DONE
)

if exist "%ProgramFiles%\Antigravity\Antigravity.exe" (
    set "ELECTRON_RUN_AS_NODE=1"
    "%ProgramFiles%\Antigravity\Antigravity.exe" "%~dp0scripts\cli\doctor.js" --fix %*
    set "EXIT_CODE=%ERRORLEVEL%"
    set "ELECTRON_RUN_AS_NODE="
    goto :DONE
)

set "AGY_HS_SCRIPT=%~dp0scripts\cli\doctor.js"
set "AGY_HS_FIXED_ARG=--fix"
set "AGY_HS_ARG_1=%~1"
set "AGY_HS_ARG_2=%~2"
set "AGY_HS_ARG_3=%~3"
set "AGY_HS_ARG_4=%~4"
set "AGY_HS_ARG_5=%~5"
set "AGY_HS_ARG_6=%~6"
set "AGY_HS_ARG_7=%~7"
set "AGY_HS_ARG_8=%~8"
set "AGY_HS_ARG_9=%~9"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; $exe = (Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Antigravity.exe' -and $_.ExecutablePath } | Select-Object -First 1).ExecutablePath; if (-not $exe) { $reg = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.DisplayName -like '*Antigravity*' } | Select-Object -First 1; if ($reg.InstallLocation) { $p = Join-Path $reg.InstallLocation 'Antigravity.exe'; if (Test-Path -LiteralPath $p) { $exe = $p } } }; if ($exe -and (Test-Path -LiteralPath $exe)) { $cliArgs = @(); if ($env:AGY_HS_FIXED_ARG) { $cliArgs += $env:AGY_HS_FIXED_ARG }; for ($i = 1; $i -le 9; $i++) { $v = [Environment]::GetEnvironmentVariable(('AGY_HS_ARG_' + $i)); if ($v) { $cliArgs += $v } }; $env:ELECTRON_RUN_AS_NODE='1'; & $exe $env:AGY_HS_SCRIPT @cliArgs; exit $LASTEXITCODE } else { Write-Host '[Error] Neither Node.js nor Antigravity.exe was found on this machine.'; exit 1 }"
set "EXIT_CODE=%ERRORLEVEL%"

:DONE
echo.
if "%ANTIGRAVITY_EXT_NO_PAUSE%"=="" pause
exit /b %EXIT_CODE%
