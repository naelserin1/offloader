#!/bin/sh
# Quita el registro del ayudante local de Offloader y su copia.
# No borra tu configuración ni los vídeos descargados.
set -eu
exec "$(cd "$(dirname "$0")" && pwd)/install.sh" --uninstall "$@"
