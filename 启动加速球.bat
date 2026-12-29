@echo off
chcp 65001 >nul
cd /d "%~dp0"

where powershell >nul 2>nul
if errorlevel 1 (
  echo   找不到 PowerShell，无法启动加速球
  pause
  exit /b 1
)

start "" /b powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0加速球.ps1"
exit
