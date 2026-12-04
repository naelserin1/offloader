#!/bin/sh
# Instala el ayudante local de Offloader en Linux y macOS.
# Es un atajo de host/install.py, que es quien hace el trabajo y funciona
# también en Windows. Acepta las mismas opciones: host/install.sh --help
#
# No necesita permisos de administrador y no toca nada fuera de tu carpeta personal.
set -eu

HOST_DIR="$(cd "$(dirname "$0")" && pwd)"

for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 &&
    "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
    exec "$candidate" "$HOST_DIR/install.py" "$@"
  fi
done

echo "Hace falta Python 3.9 o posterior y no lo encuentro." >&2
echo "En macOS: brew install python   ·   En Linux: instala python3 con tu gestor de paquetes." >&2
exit 1
