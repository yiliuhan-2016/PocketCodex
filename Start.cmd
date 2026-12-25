@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
for /f "delims=" %%i in ('powershell.exe -NoProfile -Command "(Get-AppxPackage OpenAI.Codex).InstallLocation"') do set "POCKET_CLI=%%i\app\resources\codex.exe"
if not defined POCKET_CLI for /f "delims=" %%i in ('where.exe codex.exe') do set "POCKET_CLI=%%i"
if not exist "%POCKET_CLI%" (
 echo Codex.exe missing
 pause
 exit /b 1
)
if not exist Project mkdir Project
set "ACCESS=%~2"
if defined ACCESS goto launch
title Pocket Codex - Permissions
echo.
echo  ===== 随行 Codex  ^|  选择权限 =====
echo.
echo  [1] 只读       查看文件和分析代码
echo  [2] 项目读写   可以修改项目文件
echo  [3] 完全访问   可以读写项目外文件并执行系统命令
echo.
echo  完全访问会关闭文件沙箱。持有配对码的人也能使用这些权限。
echo  请仅在可信网络使用，并设置强配对码。
choice /C 123 /N /M "请选择权限，按 1、2 或 3 键 > "
if errorlevel 4 exit /b 1
if errorlevel 3 goto full
if errorlevel 2 goto write
set "ACCESS=read"
goto launch
:write
set "ACCESS=write"
goto launch
:full
set "ACCESS=full"
:launch
echo 当前选择 %ACCESS%
node server.mjs "" "%~1" "%ACCESS%"
pause
