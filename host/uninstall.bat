@echo off
rem Quita el registro del ayudante local de Offloader y su copia.
rem No borra tu configuracion ni los videos descargados.
call "%~dp0install.bat" --uninstall %*
