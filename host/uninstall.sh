#!/usr/bin/env bash
# Quita el registro del ayudante local de Offloader.
# No borra tu configuración (~/.config/offloader) ni los vídeos descargados.
set -euo pipefail

PROJECT_DIR="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
NAME="com.offloader.host"
config_home="${XDG_CONFIG_HOME:-$HOME/.config}"

dirs=(
  "$HOME/.mozilla/native-messaging-hosts"
  "$config_home/chromium/NativeMessagingHosts"
  "$config_home/google-chrome/NativeMessagingHosts"
  "$config_home/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$PROJECT_DIR/.dev-profile/NativeMessagingHosts"
)

removed=0
for dir in "${dirs[@]}"; do
  if [ -f "$dir/$NAME.json" ]; then
    rm -f "$dir/$NAME.json"
    echo "Quitado: $dir/$NAME.json"
    removed=1
  fi
done

# ~/.mozilla la creó el instalador si no existía: se retira solo si quedó vacía.
rmdir "$HOME/.mozilla/native-messaging-hosts" 2>/dev/null || true
rmdir "$HOME/.mozilla" 2>/dev/null || true

if [ "$removed" -eq 0 ]; then
  echo "El ayudante no estaba registrado."
fi
