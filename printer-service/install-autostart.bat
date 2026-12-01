@echo off
rem Makes the printer service start by itself every time this laptop signs in.
rem Safe to run more than once.
title Set up printer service autostart
cd /d "%~dp0"

if not exist "%~dp0start-print.bat" (
  echo start-print.bat was not found next to this file.
  echo Keep both files inside the printer-service folder.
  pause
  exit /b 1
)

set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"

rem Remove older shortcuts made by hand, so the service never starts twice.
if exist "%STARTUP%\start-print.bat - Shortcut.lnk" del "%STARTUP%\start-print.bat - Shortcut.lnk"
if exist "%STARTUP%\start-print.lnk" del "%STARTUP%\start-print.lnk"
if exist "%STARTUP%\start-print.bat" del "%STARTUP%\start-print.bat"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:STARTUP + '\FuHao Printer Service.lnk'); $s.TargetPath = '%~dp0start-print.bat'; $s.WorkingDirectory = '%~dp0'; $s.WindowStyle = 7; $s.Description = 'Starts the FuHao POS printer service'; $s.Save()"

if not exist "%STARTUP%\FuHao Printer Service.lnk" (
  echo.
  echo Something went wrong: the startup shortcut was not created.
  echo Take a photo of this window and send it to the person who set up the POS.
  pause
  exit /b 1
)

echo.
echo Done. The printer service will now start by itself every time
echo this laptop is turned on and signed in.
echo.
echo Starting it now as well...
start "" /min "%~dp0start-print.bat"
echo.
pause
