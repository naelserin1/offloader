#!/usr/bin/env bash
# Registra el ayudante local de Offloader en Firefox y Chromium.
#
#   host/install.sh                      instala para el usuario actual
#   host/install.sh --firefox-dir DIR    escribe el manifiesto de Firefox en DIR
#   host/install.sh --chromium-dir DIR   escribe el manifiesto de Chromium en DIR
#
# Con alguna opción --*-dir solo se escribe en las carpetas indicadas (lo usan
# las pruebas). No necesita root y no toca nada fuera de tu carpeta personal.
set -euo pipefail

HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$HOST_DIR")"
HOST="$HOST_DIR/offloader_host.py"
NAME="com.offloader.host"
FIREFOX_ID="offloader@offloader.local"
CHROMIUM_ORIGIN="chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/"

firefox_dirs=()
chromium_dirs=()
custom=0
while [ $# -gt 0 ]; do
  case "$1" in
    --firefox-dir)
      firefox_dirs+=("${2:?falta la carpeta}")
      custom=1
      shift 2
      ;;
    --chromium-dir)
      chromium_dirs+=("${2:?falta la carpeta}")
      custom=1
      shift 2
      ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Opción desconocida: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v python3 >/dev/null; then
  echo "Hace falta python3 y no está instalado." >&2
  exit 1
fi

config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
if [ "$custom" -eq 0 ]; then
  # Firefox lee los hosts del usuario de ~/.mozilla aunque guarde el perfil en
  # ~/.config/mozilla. Crear esta carpeta no mueve el perfil (comprobado en Firefox 161).
  firefox_dirs+=("$HOME/.mozilla/native-messaging-hosts")
  for browser in chromium google-chrome BraveSoftware/Brave-Browser; do
    if [ -d "$config_home/$browser" ]; then
      chromium_dirs+=("$config_home/$browser/NativeMessagingHosts")
    fi
  done
  # Perfil de desarrollo de Chromium (npm run dev:chromium).
  if [ -d "$PROJECT_DIR/.dev-profile" ]; then
    chromium_dirs+=("$PROJECT_DIR/.dev-profile/NativeMessagingHosts")
  fi
fi

chmod +x "$HOST"

# $1 = carpeta, $2 = clave que autoriza a la extensión, $3 = su valor
write_manifest() {
  mkdir -p "$1"
  python3 - "$1/$NAME.json" "$NAME" "$HOST" "$2" "$3" <<'PY'
import json
import sys

path, name, host, key, value = sys.argv[1:6]
manifest = {
    "name": name,
    "description": "Ayudante local de Offloader",
    "path": host,
    "type": "stdio",
    key: [value],
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(manifest, handle, indent=2)
    handle.write("\n")
PY
  echo "  $1/$NAME.json"
}

echo "Manifiestos del ayudante:"
for dir in "${firefox_dirs[@]}"; do
  write_manifest "$dir" allowed_extensions "$FIREFOX_ID"
done
for dir in "${chromium_dirs[@]}"; do
  write_manifest "$dir" allowed_origins "$CHROMIUM_ORIGIN"
done

# Configuración local: dónde están las herramientas y dónde se guardan los vídeos.
# Si ya existe no se toca, para respetar lo que hayas cambiado a mano.
config="$config_home/offloader/config.json"
if [ -f "$config" ]; then
  echo "Configuración (ya existía, sin cambios): $config"
else
  mkdir -p "$(dirname "$config")"
  python3 - "$config" "$HOST_DIR" "$(command -v yt-dlp || true)" "$(command -v ffmpeg || true)" <<'PY'
import json
import sys

path, host_dir, yt_dlp, ffmpeg = sys.argv[1:5]
sys.path.insert(0, host_dir)
import offloader_host

config = {"outDir": str(offloader_host.default_out_dir())}
if yt_dlp:
    config["ytDlp"] = yt_dlp
if ffmpeg:
    config["ffmpeg"] = ffmpeg
with open(path, "w", encoding="utf-8") as handle:
    json.dump(config, handle, indent=2)
    handle.write("\n")
PY
  echo "Configuración: $config"
fi

for tool in yt-dlp ffmpeg; do
  if ! command -v "$tool" >/dev/null; then
    echo "AVISO: no encuentro $tool. Instálalo; sin él no se puede descargar." >&2
  fi
done

# Muchas plataformas de cursos cifran el vídeo con AES-128 (HLS estándar). yt-dlp
# solo lo descifra por sí mismo si tiene este módulo de Python.
if ! python3 -c "import importlib.util, sys; sys.exit(0 if any(importlib.util.find_spec(n) for n in ('Cryptodome', 'Crypto')) else 1)"; then
  echo "AVISO: falta el módulo pycryptodomex. Sin él no se pueden descargar vídeos cifrados con AES-128." >&2
  echo "       Instálalo con: sudo pacman -S python-pycryptodomex" >&2
fi

echo "Listo. Vuelve a abrir Offloader en el navegador: no hace falta reiniciarlo."
