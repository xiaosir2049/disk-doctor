@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 清理大专（管理员模式）

net session >nul 2>&1
if errorlevel 1 (
  echo    需要管理员权限，正在请求提权，请在弹窗里点「是」...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo ==========================================
echo        清理大专 - 管理员模式
echo ==========================================
echo.
echo   管理员模式下才能释放「备用运存」
echo   如果普通模式的黑窗口还开着，请先把它关掉
echo.

call :find_node
if not defined NODE_EXE goto :no_node

echo   Node: %NODE_EXE%
echo.
echo   正在启动服务（这个窗口不要关）
echo ------------------------------------------
echo.

"%NODE_EXE%" server.js
set "CODE=%ERRORLEVEL%"

echo.
echo ------------------------------------------
echo   服务已退出，退出码: %CODE%
echo ------------------------------------------
echo.
pause
exit /b %CODE%

:no_node
echo   [X] 没有找到 Node.js
echo.
echo       请先安装：https://nodejs.org
echo.
pause
exit /b 1

:find_node
set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
exit /b 0
