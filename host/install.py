#!/usr/bin/env python3
"""Instala o quita el ayudante local de Offloader.

Funciona en Linux, macOS y Windows, no necesita permisos de administrador y no
toca nada fuera de tu carpeta personal (en Windows, además, tu parte del registro).

    python3 host/install.py               instala para los navegadores que encuentre
    python3 host/install.py --all         para todos los que conoce
    python3 host/install.py --browser firefox --browser brave
    python3 host/install.py --list        qué navegadores conoce y cuáles ve
    python3 host/install.py --uninstall   quita el registro y la copia del ayudante

Qué hace: copia el ayudante a una carpeta fija, escribe un lanzador que lo
arranca con este mismo Python y registra ese lanzador en cada navegador (un
archivo JSON; en Windows, además, una clave del registro que apunta a él).
Después de instalar puedes borrar o mover la carpeta que descargaste.

Para desarrollo: `--link` no copia nada y deja el registro apuntando a esta carpeta.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path, PureWindowsPath

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import offloader_host as host  # noqa: E402

NAME = host.HOST_NAME
FIREFOX_ID, CHROMIUM_ORIGIN = host.ALLOWED_CALLERS
HELPER_FILE = "offloader_host.py"
MIN_PYTHON = (3, 9)
PROJECT_URL = "https://github.com/naelserin1/offloader"


def home() -> Path:
    return Path.home()


def xdg_config() -> Path:
    return Path(os.environ.get("XDG_CONFIG_HOME") or home() / ".config")


def mac_support() -> Path:
    return home() / "Library" / "Application Support"


# Cada navegador: de qué familia es (de eso depende el formato del registro),
# dónde busca los ayudantes del usuario en cada sistema y cómo saber si está.
# En Windows no hay carpeta: se apunta una clave del registro del usuario.
BROWSERS: list[dict] = [
    {
        "id": "firefox",
        "label": "Firefox",
        "family": "firefox",
        # Firefox lee los ayudantes de ~/.mozilla aunque guarde el perfil en ~/.config/mozilla.
        "linux": lambda: home() / ".mozilla" / "native-messaging-hosts",
        "linux_signs": lambda: [home() / ".mozilla", xdg_config() / "mozilla", "firefox"],
        "mac": lambda: mac_support() / "Mozilla" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "Firefox", Path("/Applications/Firefox.app")],
        "win": [r"Software\Mozilla\NativeMessagingHosts"],
    },
    {
        "id": "librewolf",
        "label": "LibreWolf",
        "family": "firefox",
        "linux": lambda: home() / ".librewolf" / "native-messaging-hosts",
        "linux_signs": lambda: [home() / ".librewolf", xdg_config() / "librewolf", "librewolf"],
        "mac": lambda: mac_support() / "LibreWolf" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "LibreWolf", Path("/Applications/LibreWolf.app")],
        "win": [r"Software\Mozilla\NativeMessagingHosts", r"Software\LibreWolf\NativeMessagingHosts"],
    },
    {
        "id": "chrome",
        "label": "Google Chrome",
        "family": "chromium",
        "linux": lambda: xdg_config() / "google-chrome" / "NativeMessagingHosts",
        "linux_signs": lambda: [xdg_config() / "google-chrome"],
        "mac": lambda: mac_support() / "Google" / "Chrome" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "Google" / "Chrome", Path("/Applications/Google Chrome.app")],
        "win": [r"Software\Google\Chrome\NativeMessagingHosts"],
    },
    {
        "id": "chromium",
        "label": "Chromium",
        "family": "chromium",
        "linux": lambda: xdg_config() / "chromium" / "NativeMessagingHosts",
        "linux_signs": lambda: [xdg_config() / "chromium"],
        "mac": lambda: mac_support() / "Chromium" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "Chromium", Path("/Applications/Chromium.app")],
        "win": [r"Software\Chromium\NativeMessagingHosts"],
    },
    {
        "id": "brave",
        "label": "Brave",
        "family": "chromium",
        "linux": lambda: xdg_config() / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts",
        "linux_signs": lambda: [xdg_config() / "BraveSoftware" / "Brave-Browser"],
        "mac": lambda: mac_support() / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "BraveSoftware" / "Brave-Browser", Path("/Applications/Brave Browser.app")],
        # En Windows, Brave y Vivaldi leen la clave de Chrome.
        "win": [r"Software\Google\Chrome\NativeMessagingHosts", r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts"],
    },
    {
        "id": "edge",
        "label": "Microsoft Edge",
        "family": "chromium",
        "linux": lambda: xdg_config() / "microsoft-edge" / "NativeMessagingHosts",
        "linux_signs": lambda: [xdg_config() / "microsoft-edge"],
        "mac": lambda: mac_support() / "Microsoft Edge" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "Microsoft Edge", Path("/Applications/Microsoft Edge.app")],
        "win": [r"Software\Microsoft\Edge\NativeMessagingHosts"],
    },
    {
        "id": "vivaldi",
        "label": "Vivaldi",
        "family": "chromium",
        "linux": lambda: xdg_config() / "vivaldi" / "NativeMessagingHosts",
        "linux_signs": lambda: [xdg_config() / "vivaldi"],
        "mac": lambda: mac_support() / "Vivaldi" / "NativeMessagingHosts",
        "mac_signs": lambda: [mac_support() / "Vivaldi", Path("/Applications/Vivaldi.app")],
        "win": [r"Software\Google\Chrome\NativeMessagingHosts"],
    },
]
BROWSER_IDS = [browser["id"] for browser in BROWSERS]


def system() -> str:
    return host.platform_name()


def data_dir() -> Path:
    """Dónde viven la copia del ayudante y su lanzador."""
    if host.IS_WINDOWS:
        return Path(os.environ.get("LOCALAPPDATA") or home() / "AppData" / "Local") / "Offloader"
    if host.IS_MAC:
        return mac_support() / "Offloader"
    return Path(os.environ.get("XDG_DATA_HOME") or home() / ".local" / "share") / "offloader"


def detected(browser: dict) -> bool:
    """¿Parece que este navegador está en el equipo? En Windows no se mira: se apuntan todos."""
    if host.IS_WINDOWS:
        return True
    for sign in browser[f"{system()}_signs"]():
        if isinstance(sign, str):
            if shutil.which(sign):
                return True
        elif sign.exists():
            return True
    return False


def manifest_dir(browser: dict) -> Path:
    return browser[system()]()


def manifest(family: str, launcher: Path) -> dict:
    """El registro del ayudante: quién es, cómo se arranca y qué extensión puede hablarle."""
    allowed = {"allowed_extensions": [FIREFOX_ID]} if family == "firefox" else {"allowed_origins": [CHROMIUM_ORIGIN]}
    return {
        "name": NAME,
        "description": "Ayudante local de Offloader",
        "path": str(launcher),
        "type": "stdio",
        **allowed,
    }


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def launcher_name() -> str:
    return "offloader-host.bat" if host.IS_WINDOWS else "offloader-host"


# Carpetas de Windows que se pueden nombrar por su variable, de la más concreta a la más general.
WINDOWS_ROOTS = ("LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "ProgramData", "SystemRoot")


def bat_path(path: object) -> str:
    """Una ruta para escribirla en un .bat, entre comillas.

    cmd.exe no lee los .bat en UTF-8, sino con la página de códigos de la consola:
    una ruta con tilde o eñe escrita tal cual (C:\\Users\\José\\…, que es donde se
    instala Python por defecto) llegaría rota. Si la ruta tiene letras fuera de
    ASCII, se nombra su comienzo por la variable de entorno (%LOCALAPPDATA%…), que
    cmd expande al ejecutar y sin pasar por ninguna codificación.
    El % se dobla; las comillas no pueden aparecer en una ruta de Windows.
    """
    text = str(path)
    if not text.isascii():
        for name in WINDOWS_ROOTS:
            root = (os.environ.get(name) or "").rstrip("\\")
            if root and text.lower().startswith(root.lower() + "\\"):
                rest = text[len(root) :]
                if rest.isascii():
                    return '"%' + name + "%" + rest.replace("%", "%%") + '"'
    return '"' + text.replace("%", "%%") + '"'


def launcher_text(python: str, helper: Path, beside: bool = False) -> str:
    """El programa que arranca el navegador: este Python, con el ayudante y lo que el navegador le pase.

    `-I` hace que Python ignore las variables de entorno PYTHON* y la carpeta de
    paquetes del usuario: el ayudante solo usa la librería estándar.
    `beside`: el ayudante está en la misma carpeta que el lanzador (lo normal).
    """
    if host.IS_WINDOWS:
        program = bat_path(python)
        # %~dp0 es la carpeta del propio .bat: no hace falta escribir la ruta.
        # PureWindowsPath y no Path: parte por \\ también cuando esto se prueba fuera de Windows.
        script = '"%~dp0' + PureWindowsPath(str(helper)).name + '"' if beside else bat_path(helper)
        lines = ["@echo off"]
        if not (program + script).isascii():
            # Queda una ruta con letras fuera de ASCII escrita tal cual: se le pide a cmd que lea en UTF-8.
            lines.append("chcp 65001 >nul 2>nul")
        lines.append(f"{program} -I {script} %*")
        return "\r\n".join(lines) + "\r\n"
    return (
        "#!/bin/sh\n"
        "# Lanzador del ayudante de Offloader. Lo escribe host/install.py: no lo edites a mano.\n"
        f'exec {shlex.quote(str(python))} -I {shlex.quote(str(helper))} "$@"\n'
    )


def write_launcher(folder: Path, python: str, helper: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    launcher = folder / launcher_name()
    with open(launcher, "w", encoding="utf-8", newline="") as handle:
        handle.write(launcher_text(python, helper, beside=Path(helper).parent == folder))
    if not host.IS_WINDOWS:
        launcher.chmod(0o755)
    return launcher


# --- Registro de Windows ------------------------------------------------------


def registry_set(key: str, manifest_path: Path) -> None:
    import winreg  # solo existe en Windows

    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key + "\\" + NAME) as handle:
        winreg.SetValueEx(handle, "", 0, winreg.REG_SZ, str(manifest_path))


def registry_get(key: str) -> str | None:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key + "\\" + NAME) as handle:
            value, _kind = winreg.QueryValueEx(handle, "")
            return value if isinstance(value, str) else None
    except OSError:
        return None


def registry_delete(key: str) -> bool:
    import winreg

    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key + "\\" + NAME)
        return True
    except OSError:
        return False


# --- Avisos -------------------------------------------------------------------


def say(text: str = "") -> None:
    print(text)


def install_command(tools: list[str]) -> str:
    """Con qué se instalan en este sistema las herramientas que faltan."""
    if host.IS_WINDOWS:
        ids = {"yt-dlp": "yt-dlp.yt-dlp", "ffmpeg": "Gyan.FFmpeg"}
        return " ; ".join(f"winget install {ids[tool]}" for tool in tools)
    if host.IS_MAC:
        return "brew install " + " ".join(tools)
    for manager, command in (
        ("pacman", "sudo pacman -S"),
        ("apt", "sudo apt install"),
        ("dnf", "sudo dnf install"),
        ("zypper", "sudo zypper install"),
    ):
        if shutil.which(manager):
            return f"{command} {' '.join(tools)}"
    return "instala " + " y ".join(tools) + " con el gestor de paquetes de tu sistema"


def store_python() -> bool:
    """El Python de Microsoft Store escribe en una copia privada del registro y de AppData:
    lo que instalara no lo vería ningún navegador."""
    return host.IS_WINDOWS and "windowsapps" in (part.lower() for part in Path(sys.executable).parts)


# --- Instalar y quitar --------------------------------------------------------


def pick_browsers(args: argparse.Namespace) -> list[dict]:
    if args.browser:
        return [browser for browser in BROWSERS if browser["id"] in args.browser]
    if args.all:
        return list(BROWSERS)
    found = [browser for browser in BROWSERS if detected(browser)]
    return found or [BROWSERS[0]]


def dev_profile_dirs() -> list[Path]:
    """Perfil de desarrollo de Chromium (`npm run dev:chromium`), si esta carpeta es la del proyecto."""
    profile = HERE.parent / ".dev-profile"
    return [profile / "NativeMessagingHosts"] if profile.is_dir() else []


def install(args: argparse.Namespace) -> int:
    if sys.version_info < MIN_PYTHON:
        say(f"Hace falta Python {MIN_PYTHON[0]}.{MIN_PYTHON[1]} o posterior; este es {sys.version.split()[0]}.")
        return 1
    if store_python() and not args.force:
        say("Este Python es el de Microsoft Store, que no puede registrar el ayudante donde")
        say("lo buscan los navegadores. Instala Python desde https://www.python.org/downloads/")
        say("(o con: winget install Python.Python.3.13) y vuelve a ejecutar el instalador.")
        return 1

    source = HERE / HELPER_FILE
    target = Path(args.dest).expanduser().resolve() if args.dest else data_dir()
    if args.link:
        helper = source
    else:
        target.mkdir(parents=True, exist_ok=True)
        helper = target / HELPER_FILE
        # copyfile y no copy2: en macOS no arrastra la marca de "descargado de Internet".
        shutil.copyfile(source, helper)
    if not host.IS_WINDOWS:
        helper.chmod(0o755)
    launcher = write_launcher(target, args.python or sys.executable, helper)

    custom = bool(args.firefox_dir or args.chromium_dir)
    written: list[str] = []
    if custom:
        # Solo las carpetas indicadas (lo usan las pruebas y los navegadores que no están en la lista).
        for family, folders in (("firefox", args.firefox_dir), ("chromium", args.chromium_dir)):
            for folder in folders:
                path = Path(folder).expanduser() / f"{NAME}.json"
                write_json(path, manifest(family, launcher))
                written.append(str(path))
    elif host.IS_WINDOWS:
        # Un manifiesto por familia junto al lanzador, y una clave del registro por navegador.
        files = {family: target / f"{NAME}.{family}.json" for family in ("firefox", "chromium")}
        for family, path in files.items():
            write_json(path, manifest(family, launcher))
        keys: dict[str, str] = {}
        for browser in pick_browsers(args):
            for key in browser["win"]:
                keys.setdefault(key, browser["family"])
        for key, family in keys.items():
            registry_set(key, files[family])
            written.append(f"HKCU\\{key}\\{NAME}")
    else:
        for browser in pick_browsers(args):
            path = manifest_dir(browser) / f"{NAME}.json"
            write_json(path, manifest(browser["family"], launcher))
            written.append(f"{browser['label']}: {path}")
        # El perfil de desarrollo está en la carpeta del código, no en la personal:
        # solo se toca cuando se pide expresamente trabajar sobre esta carpeta.
        for folder in dev_profile_dirs() if args.link else []:
            path = folder / f"{NAME}.json"
            write_json(path, manifest("chromium", launcher))
            written.append(f"Perfil de desarrollo: {path}")

    say("Ayudante de Offloader " + host.VERSION)
    say(f"  Programa:  {helper}")
    say(f"  Lanzador:  {launcher}")
    say("Registrado en:")
    for line in written:
        say(f"  {line}")

    # Configuración local: dónde están las herramientas y dónde se guardan los vídeos.
    # Si ya existe no se toca, para respetar lo que hayas cambiado a mano.
    config = host.config_path()
    if config.is_file():
        say(f"Configuración (ya existía, sin cambios): {config}")
    else:
        data = {"outDir": str(host.default_out_dir())}
        for key, tool in (("ytDlp", "yt-dlp"), ("ffmpeg", "ffmpeg")):
            found = host.which(tool)
            if found:
                data[key] = found
        write_json(config, data)
        say(f"Configuración: {config}")

    # Se pregunta al ayudante ya instalado, arrancado como lo arrancará el navegador.
    say()
    python = args.python or sys.executable
    try:
        report = subprocess.run(
            [python, "-I", str(helper), "--check"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=90, check=False
        )
        say(report.stdout.rstrip() or report.stderr.rstrip())
    except (OSError, subprocess.SubprocessError) as error:
        say(f"AVISO: no se pudo arrancar el ayudante instalado: {error}")
        return 1

    ready = host.load_config()
    missing = [tool for key, tool in (("ytDlp", "yt-dlp"), ("ffmpeg", "ffmpeg")) if not ready[key]]
    say()
    if missing:
        say(f"FALTA {' y '.join(missing)}: sin eso no se puede descargar. Instálalo con:")
        say(f"  {install_command(missing)}")
        say("y vuelve a abrir Offloader. No hace falta repetir esta instalación.")
    else:
        say("Listo. Vuelve a abrir Offloader en el navegador: no hace falta reiniciarlo.")
    return 0


def remove_file(path: Path, removed: list[str]) -> None:
    try:
        if path.is_file() or path.is_symlink():
            path.unlink()
            removed.append(str(path))
    except OSError as error:
        say(f"No se pudo quitar {path}: {error}")


def remove_if_empty(folder: Path) -> None:
    try:
        folder.rmdir()
    except OSError:
        pass


def uninstall(args: argparse.Namespace) -> int:
    removed: list[str] = []
    target = Path(args.dest).expanduser().resolve() if args.dest else data_dir()

    custom = [*args.firefox_dir, *args.chromium_dir]
    for folder in custom:
        remove_file(Path(folder).expanduser() / f"{NAME}.json", removed)
    if custom:
        pass  # Con carpetas indicadas a mano solo se tocan esas, igual que al instalar.
    elif host.IS_WINDOWS:
        ours = {str(target / f"{NAME}.{family}.json").lower() for family in ("firefox", "chromium")}
        for key in sorted({key for browser in BROWSERS for key in browser["win"]}):
            # Solo se borra una clave que apunta a nuestra copia: otra instalación no es cosa nuestra.
            value = registry_get(key)
            if value is not None and (value.lower() in ours or args.force) and registry_delete(key):
                removed.append(f"HKCU\\{key}\\{NAME}")
        for family in ("firefox", "chromium"):
            remove_file(target / f"{NAME}.{family}.json", removed)
    else:
        for browser in BROWSERS:
            folder = manifest_dir(browser)
            remove_file(folder / f"{NAME}.json", removed)
            if browser["id"] == "firefox" and host.platform_name() == "linux":
                # ~/.mozilla la creó el instalador si no existía: se retira solo si quedó vacía.
                remove_if_empty(folder)
                remove_if_empty(folder.parent)
        for folder in dev_profile_dirs() if args.link else []:
            remove_file(folder / f"{NAME}.json", removed)

    remove_file(target / launcher_name(), removed)
    remove_file(target / HELPER_FILE, removed)
    remove_if_empty(target)

    if removed:
        say("Quitado:")
        for line in removed:
            say(f"  {line}")
    else:
        say("El ayudante no estaba registrado.")
    say(f"No se han tocado tu configuración ({host.config_path()}) ni los vídeos descargados.")
    return 0


def list_browsers() -> int:
    say(f"Sistema: {system()}")
    for browser in BROWSERS:
        if host.IS_WINDOWS:
            where = ", ".join("HKCU\\" + key for key in browser["win"])
            state = ""
        else:
            where = str(manifest_dir(browser))
            state = "  [encontrado]" if detected(browser) else ""
        say(f"  {browser['id']:<10} {browser['label']:<15} {where}{state}")
    return 0


def parse(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="install.py",
        description="Instala o quita el ayudante local de Offloader. No necesita permisos de administrador.",
        epilog=f"Más información: {PROJECT_URL}",
    )
    parser.add_argument("--uninstall", action="store_true", help="quita el registro y la copia del ayudante")
    parser.add_argument("--list", action="store_true", help="enseña los navegadores que conoce y cuáles ve instalados")
    parser.add_argument("--all", action="store_true", help="registra el ayudante en todos los navegadores conocidos")
    parser.add_argument("--browser", action="append", default=[], choices=BROWSER_IDS, metavar="NOMBRE",
                        help="solo en este navegador (se puede repetir): " + ", ".join(BROWSER_IDS))
    parser.add_argument("--firefox-dir", action="append", default=[], metavar="CARPETA",
                        help="escribe el registro para un navegador de la familia de Firefox en esta carpeta")
    parser.add_argument("--chromium-dir", action="append", default=[], metavar="CARPETA",
                        help="lo mismo para uno de la familia de Chromium")
    parser.add_argument("--dest", metavar="CARPETA", help="dónde copiar el ayudante y su lanzador")
    parser.add_argument("--link", action="store_true", help="no copia el ayudante: usa el de esta carpeta (desarrollo)")
    parser.add_argument("--python", metavar="RUTA", help="intérprete de Python que usará el ayudante (por defecto, este)")
    parser.add_argument("--force", action="store_true", help="sigue adelante aunque una comprobación diga que no")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(errors="replace")  # una consola antigua de Windows no pinta todo
    except (AttributeError, ValueError):
        pass
    args = parse(sys.argv[1:] if argv is None else argv)
    if args.list:
        return list_browsers()
    return uninstall(args) if args.uninstall else install(args)


if __name__ == "__main__":
    sys.exit(main())
