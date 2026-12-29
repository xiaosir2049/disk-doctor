@echo off
chcp 65001 >nul
cd /d "%~dp0"
title C 盘清理看板

echo ==========================================
echo           磁盘医生 - 启动中
echo ==========================================
echo.
echo   目录: %CD%
echo.

call :find_node
if not defined NODE_EXE goto :no_node

echo   Node: %NODE_EXE%
echo.
echo   正在启动服务（这个黑窗口不要关，关掉就等于退出工具）
echo ------------------------------------------
echo.

"%NODE_EXE%" server.js
set "CODE=%ERRORLEVEL%"

echo.
echo ------------------------------------------
echo   服务已退出，退出码: %CODE%
if not "%CODE%"=="0" (
  echo.
  echo   [!] 上面如果有红字报错，把它截图发给开发者
  echo       常见原因：端口 7788 被别的程序占用
)
echo ------------------------------------------
echo.
pause
exit /b %CODE%

:no_node
echo   [X] 没有找到 Node.js
echo.
echo       请先安装：https://nodejs.org
echo       下载 LTS 版本，一路点"下一步"装完，再双击本文件。
echo.
pause
exit /b 1

:find_node
set "NODE_EXE="
rem 优先用项目内自带的运行时，换电脑、发给别人都不用装 Node
if exist "%~dp0_runtime\node.exe" set "NODE_EXE=%~dp0_runtime\node.exe"
if not defined NODE_EXE where node >nul 2>nul
if not defined NODE_EXE if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\nodejs\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\scoop\apps\nodejs\current\node.exe" set "NODE_EXE=%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
exit /b 0
