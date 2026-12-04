@echo off
cd /d "%~dp0"
node agent\sync-now.js
echo.
pause
