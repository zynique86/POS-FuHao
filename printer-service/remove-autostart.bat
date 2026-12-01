@echo off
rem Stops the printer service from starting by itself at sign-in.
rem It does not close a printer service window that is already open.
title Remove printer service autostart
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
if exist "%STARTUP%\FuHao Printer Service.lnk" del "%STARTUP%\FuHao Printer Service.lnk"
if exist "%STARTUP%\start-print.bat - Shortcut.lnk" del "%STARTUP%\start-print.bat - Shortcut.lnk"
if exist "%STARTUP%\start-print.lnk" del "%STARTUP%\start-print.lnk"
echo Autostart is off. The printer service will no longer start by itself.
echo To turn it back on, double-click install-autostart.bat.
pause
