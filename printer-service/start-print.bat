@echo off
rem Starts the FuHao POS printer service and restarts it if it ever stops.
rem install-autostart.bat makes Windows run this file at every sign-in.
title FuHao Printer Service
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed on this laptop.
  echo Install the LTS version from nodejs.org, then restart the laptop.
  pause
  exit /b 1
)

if not exist ".env" (
  echo The .env settings file is missing from this folder:
  echo   %~dp0
  echo Printing cannot start without it. Ask the person who set up the POS.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo First run: installing the printer service. Please wait...
  call npm install
)

:loop
echo.
echo [%date% %time%] Starting printer service...
node index.js
if "%errorlevel%"=="3" goto already_running
echo.
echo [%date% %time%] The printer service stopped. Restarting in 10 seconds...
echo Do not close this window. Printing stops when it is closed.
timeout /t 10 /nobreak >nul
goto loop

:already_running
echo.
echo The printer service is already running in another window.
echo This extra window will close by itself.
timeout /t 10 >nul
exit /b 0
