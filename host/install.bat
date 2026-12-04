@echo off
rem Instala el ayudante local de Offloader en Windows.
rem Es un atajo de install.py y acepta las mismas opciones: install.bat --help
setlocal
set "OFFLOADER_PY="
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul && set "OFFLOADER_PY=py -3"
if not defined OFFLOADER_PY python -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul && set "OFFLOADER_PY=python"
if not defined OFFLOADER_PY (
  echo Hace falta Python 3.9 o posterior y no lo encuentro.
  echo Instalalo desde https://www.python.org/downloads/ o con: winget install Python.Python.3.13
  echo Despues cierra esta ventana y vuelve a ejecutar install.bat
  if "%~1"=="" pause
  exit /b 1
)
%OFFLOADER_PY% "%~dp0install.py" %*
set "OFFLOADER_RESULT=%ERRORLEVEL%"
rem Con doble clic no hay argumentos: se espera una tecla para que de tiempo a leer.
if "%~1"=="" pause
exit /b %OFFLOADER_RESULT%
