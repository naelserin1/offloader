#!/usr/bin/env python3
"""Empaqueta el ayudante local para publicarlo: .output/offloader-helper-<versión>.zip.

Dentro va la carpeta `host/` con el ayudante y sus instaladores, tal como los
nombran los avisos de la extensión («ejecuta host/install.sh»), más la licencia
y unas instrucciones mínimas. Sin pruebas ni nada más.

El zip sale idéntico cada vez: orden fijo, fecha fija y permisos fijos.
"""
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = [
    ("host/offloader_host.py", 0o755),
    ("host/install.py", 0o755),
    ("host/install.sh", 0o755),
    ("host/uninstall.sh", 0o755),
    ("host/install.bat", 0o644),
    ("host/uninstall.bat", 0o644),
    ("LICENSE", 0o644),
]
README = """Offloader: ayudante local
=========================

La extensión del navegador detecta los vídeos y los documentos; este programa
es el que los descarga (los vídeos, con yt-dlp y ffmpeg) y el que los guarda en
la carpeta que elijas. Sin él, Offloader no descarga nada.

Necesitas Python 3.9 o posterior, yt-dlp y ffmpeg.

  Linux y macOS   abre una terminal en esta carpeta y ejecuta:  host/install.sh
  Windows         doble clic en:  host\\install.bat

El instalador no necesita permisos de administrador. Copia el ayudante a tu
carpeta de usuario, lo registra en los navegadores que encuentra y te dice si
falta algo. Después vuelve a abrir Offloader; si sigue diciendo que falta el
ayudante, reinicia el navegador.

Si ya tenías una versión anterior, ejecutar el instalador la actualiza. Tu
carpeta de descargas y tu configuración se conservan.

Para quitarlo: host/uninstall.sh (Linux y macOS) o host\\uninstall.bat (Windows).

Más información: https://github.com/naelserin1/offloader
"""


def entry(name: str, mode: int) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3  # Unix: para que se conserve el permiso de ejecución
    info.external_attr = (0o100000 | mode) << 16
    return info


def main() -> int:
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    out_dir = ROOT / ".output"
    out_dir.mkdir(exist_ok=True)
    target = out_dir / f"offloader-helper-{version}.zip"
    prefix = f"offloader-helper-{version}/"
    with zipfile.ZipFile(target, "w") as archive:
        for name, mode in FILES:
            data = (ROOT / name).read_bytes()
            if name.endswith(".bat"):
                # cmd.exe necesita finales de línea CRLF, venga como venga la copia de trabajo.
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            else:
                data = data.replace(b"\r\n", b"\n")
            archive.writestr(entry(prefix + name, mode), data)
        archive.writestr(entry(prefix + "LEEME.txt", 0o644), README.encode("utf-8"))
    print(f"{target.relative_to(ROOT)}  ({target.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
