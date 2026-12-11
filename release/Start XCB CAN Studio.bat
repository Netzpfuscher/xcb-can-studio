@echo off
setlocal
title XCB CAN Studio
cd /d "%~dp0"
set "XCB_WORKSPACE_DIR=%~dp0workspace"
echo Starting XCB CAN Studio...
"%~dp0node.exe" "%~dp0app\launcher.js"
if errorlevel 1 pause
endlocal
