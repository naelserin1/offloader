#!/usr/bin/env python3
"""Ayudante local de Offloader (native messaging host).

La extensión le manda por stdin qué descargar y él lanza yt-dlp (para vídeo) o
se baja el archivo él mismo (para documentos). Solo usa la librería estándar y
funciona en Linux, macOS y Windows (Python 3.9 o posterior).

Reglas que este archivo no debe romper (ver CLAUDE.md):
  - Nunca se lanza una shell: los procesos van con lista de argumentos y `--`
    antes de la URL.
  - Todo lo que llega de la extensión se valida antes de usarse.
  - Las cookies se escriben en un archivo temporal 0600 y se borran al acabar.
    No se registran en ningún sitio.
  - La carpeta de destino vive en la configuración local. La extensión puede
    pedir cambiarla, pero quien la elige es el usuario (en un diálogo del sistema
    o escribiendo la ruta) y aquí se valida: ni carpetas ocultas ni del sistema.
  - Lo que habla con Internet corre en un proceso aparte y, en Linux, aislado:
    yt-dlp, ffmpeg y la descarga de documentos (`--fetch`).

A mano:
  offloader_host.py --check     dice qué ha encontrado en este equipo
  offloader_host.py --version

Los modos `--fetch` y `--pick` son internos: los lanza este mismo script.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

VERSION = "0.3.0"
HOST_NAME = "com.offloader.host"
ALLOWED_CALLERS = (
    "offloader@offloader.local",  # Firefox y derivados
    "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/",  # Chromium y derivados
)
# Lo que este ayudante sabe hacer además de bajar vídeo. La extensión lo mira
# antes de pedirlo: uno antiguo no lo anuncia y ella no se lo pide.
FEATURES = ("audio", "container", "subtitles", "folder", "documents", "audiolang", "queue")

IS_WINDOWS = os.name == "nt"
IS_MAC = sys.platform == "darwin"


def platform_name() -> str:
    return "win" if IS_WINDOWS else "mac" if IS_MAC else "linux"


MAX_MESSAGE_BYTES = 8 * 1024 * 1024
MAX_URL_LENGTH = 8192
MAX_HEADER_LENGTH = 4096
MAX_COOKIES = 300
MAX_NAME_BYTES = 180
MAX_ACTIVE_DOWNLOADS = 3
# Las que esperan turno cuando la extensión pide ponerlas en cola.
MAX_QUEUED_DOWNLOADS = 40
MAX_SUB_LANGS = 6
MAX_AUDIO_LANGS = 4
MAX_PATH_LENGTH = 1024
MAX_RECENT_DIRS = 5
# Un documento más grande que esto no es un documento.
MAX_DOCUMENT_BYTES = 4 * 1024 * 1024 * 1024
MAX_REDIRECTS = 10
FETCH_TIMEOUT = 30
# Lo que se espera a que el usuario elija carpeta en el diálogo del sistema.
PICK_TIMEOUT = 600
PROGRESS_INTERVAL = 0.3
HEARTBEAT_INTERVAL = 2.0
PROBE_TIMEOUT = 30

ALLOWED_HEADERS = {"referer": "Referer", "origin": "Origin"}
MIN_HEIGHT, MAX_HEIGHT = 100, 4320
AUDIO_FORMATS = ("mp3", "m4a", "opus")
CONTAINERS = ("mp4", "mkv")

# Documentos que se bajan tal cual, y cómo empieza de verdad cada uno. Lo que el
# sitio devuelva tiene que empezar así: una página de inicio de sesión guardada
# como "apuntes.pdf" no le sirve a nadie. Sin formatos con macros ni ejecutables.
ZIP_MAGIC = b"PK\x03\x04"
OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
DOCUMENT_FORMATS: dict[str, bytes] = {
    "pdf": b"%PDF-",
    **{ext: ZIP_MAGIC for ext in ("pptx", "ppsx", "docx", "xlsx", "odp", "odt", "ods", "key")},
    **{ext: OLE_MAGIC for ext in ("ppt", "pps", "doc", "xls")},
}

# Idiomas que algunos sitios escriben con tres letras ("spa" por "es").
LANGUAGE_ALIASES = {
    "es": ("spa",), "en": ("eng",), "fr": ("fra", "fre"), "de": ("deu", "ger"), "it": ("ita",),
    "pt": ("por",), "ca": ("cat",), "gl": ("glg",), "eu": ("eus", "baq"), "ja": ("jpn",),
    "ko": ("kor",), "zh": ("zho", "chi"), "ru": ("rus",), "ar": ("ara",), "nl": ("nld", "dut"),
}  # fmt: skip

# Carpeta de trabajo de una descarga, dentro de la de destino: `.offloader-<pid>-…`.
WORK_PREFIX = ".offloader-"
WORK_DIR_RE = re.compile(r"^\.offloader-(\d+)-")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
SUB_LANG_RE = re.compile(r"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$")
# Nombres que Windows reserva para dispositivos: un archivo no puede llamarse así.
WINDOWS_RESERVED = frozenset(
    ["CON", "PRN", "AUX", "NUL", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10))]
)

PROGRESS_PREFIX = "OFFLOADER_PROGRESS "
POST_PREFIX = "OFFLOADER_POST "
FILE_PREFIX = "OFFLOADER_FILE "
PLAN_PREFIX = "OFFLOADER_PLAN "
PROGRESS_TEMPLATE = (
    "download:" + PROGRESS_PREFIX + "%(progress.status)s|%(progress.downloaded_bytes)s|"
    "%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|"
    "%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s|%(info.format_id)s"
)
POST_TEMPLATE = "postprocess:" + POST_PREFIX + "%(progress.status)s|%(progress.postprocessor)s"
# Antes de descargar: de cuántas partes consta (vídeo y audio suelen ir aparte) y cuánto pesan.
PLAN_TEMPLATE = (
    "before_dl:" + PLAN_PREFIX + "%(format_id)s|%(requested_formats.:.filesize)j|"
    "%(requested_formats.:.filesize_approx)j"
)

# Solo audio: la pista de audio si va aparte; si va junto al vídeo, la variante
# pequeña, que pesa mucho menos y suele llevar el mismo audio.
AUDIO_SELECTOR = "ba/b[height<=?480]/b"

# Lo que avisa yt-dlp cuando, por no tener con qué descifrar, le pasa el trabajo a ffmpeg.
DELEGATION_MARK = "pycryptodomex is not available"


class Invalid(ValueError):
    """Un mensaje de la extensión que no pasa la validación."""


def crypto_hint() -> str:
    """Qué instalar para descifrar AES-128, según el sistema."""
    base = "Este vídeo va cifrado (AES-128) y a yt-dlp le falta el módulo pycryptodomex para descifrarlo. "
    if IS_WINDOWS:
        return base + "El yt-dlp.exe oficial ya lo trae: winget install yt-dlp.yt-dlp"
    if IS_MAC:
        return base + "El yt-dlp de Homebrew ya lo trae: brew install yt-dlp"
    return base + (
        "Instálalo con: sudo pacman -S python-pycryptodomex (Arch), "
        "sudo apt install python3-pycryptodome (Debian, Ubuntu) "
        "o sudo dnf install python3-pycryptodomex (Fedora)"
    )


def crypto_available() -> bool:
    """¿Tiene pycryptodomex el Python de este script? Solo vale si yt-dlp usa el mismo."""
    return any(importlib.util.find_spec(name) is not None for name in ("Cryptodome", "Crypto"))


def explain_failure(last_error: str | None, code: int, needs_crypto: bool, tool: str = "yt-dlp") -> str:
    """Mensaje para el usuario cuando la descarga termina mal."""
    if needs_crypto:
        return crypto_hint()
    return (last_error or f"{tool} terminó con código {code}")[:600]


# --- Configuración ----------------------------------------------------------


def config_path() -> Path:
    if IS_WINDOWS:
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "Offloader" / "config.json"
    if IS_MAC:
        return Path.home() / "Library" / "Application Support" / "Offloader" / "config.json"
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "offloader" / "config.json"


def _windows_videos() -> Path | None:
    """La carpeta Vídeos del usuario en Windows, que puede no estar en su sitio habitual."""
    try:
        import winreg  # solo existe en Windows

        key = r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
            value, _kind = winreg.QueryValueEx(handle, "My Video")
        found = os.path.expandvars(value) if isinstance(value, str) else ""
        return Path(found) if found and os.path.isabs(found) else None
    except (ImportError, OSError):
        return None


def _xdg_videos() -> Path | None:
    opener = shutil.which("xdg-user-dir")
    if not opener:
        return None
    try:
        found = subprocess.run(
            [opener, "VIDEOS"], capture_output=True, text=True, timeout=5, check=False
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    # Sin carpeta de vídeos configurada devuelve el propio HOME.
    return Path(found) if found and Path(found) != Path.home() else None


def default_out_dir() -> Path:
    if IS_WINDOWS:
        videos = _windows_videos() or Path.home() / "Videos"
    elif IS_MAC:
        videos = Path.home() / "Movies"
    else:
        videos = _xdg_videos() or Path.home() / "Videos"
    return videos / "Offloader"


def extra_bin_dirs() -> list[str]:
    """Carpetas donde suelen estar yt-dlp y ffmpeg y que el navegador no trae en su PATH.

    En macOS una aplicación gráfica arranca con un PATH mínimo, sin Homebrew. En
    Windows, lo recién instalado con winget no aparece hasta reiniciar el navegador.
    """
    home = Path.home()
    if IS_WINDOWS:
        local = os.environ.get("LOCALAPPDATA") or str(home / "AppData" / "Local")
        return [str(Path(local) / "Microsoft" / "WinGet" / "Links"), str(home / "scoop" / "shims")]
    if IS_MAC:
        return ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", str(home / ".local" / "bin")]
    return []


def search_path() -> str:
    current = [entry for entry in os.environ.get("PATH", os.defpath).split(os.pathsep) if entry]
    return os.pathsep.join(current + [entry for entry in extra_bin_dirs() if entry not in current])


def which(name: str) -> str | None:
    return shutil.which(name, path=search_path())


def child_env() -> dict[str, str]:
    """Entorno de yt-dlp: el mismo PATH con el que se le buscó, y salida en UTF-8."""
    env = dict(os.environ)
    env["PATH"] = search_path()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    return env


def load_config() -> dict:
    """Configuración local. La escribe el instalador; lo que falte se deduce."""
    data: dict = {}
    try:
        loaded = json.loads(config_path().read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except (OSError, ValueError):
        pass

    def tool(key: str, name: str) -> str | None:
        value = data.get(key)
        if isinstance(value, str) and os.path.isabs(value) and os.path.isfile(value) and os.access(value, os.X_OK):
            return value
        return which(name)

    out_dir = data.get("outDir")
    recent = data.get("recentDirs")
    return {
        "outDir": Path(out_dir).expanduser() if isinstance(out_dir, str) and out_dir else default_out_dir(),
        # Carpetas de destino anteriores, de la más reciente a la más antigua.
        "recentDirs": [Path(item) for item in recent if isinstance(item, str) and os.path.isabs(item)][:MAX_RECENT_DIRS]
        if isinstance(recent, list)
        else [],
        "ytDlp": tool("ytDlp", "yt-dlp"),
        "ffmpeg": tool("ffmpeg", "ffmpeg"),
        "bwrap": None if IS_WINDOWS or IS_MAC else tool("bwrap", "bwrap"),
        # El aislamiento se usa siempre que se pueda; "sandbox": false en la configuración lo apaga.
        "sandbox": data.get("sandbox") is not False,
    }


def save_folder(out_dir: Path, recent: list[Path]) -> None:
    """Apunta la carpeta de destino en la configuración, sin tocar lo demás que haya en ella."""
    path = config_path()
    data: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except (OSError, ValueError):
        pass
    data["outDir"] = str(out_dir)
    data["recentDirs"] = [str(item) for item in recent]
    path.parent.mkdir(parents=True, exist_ok=True)
    # Se escribe aparte y se cambia de golpe: un corte a medias no deja la configuración rota.
    temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temp, path)


def free_bytes(folder: Path) -> int | None:
    """Espacio libre donde está (o estará) esa carpeta."""
    probe = folder
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    try:
        return int(shutil.disk_usage(probe).free)
    except OSError:
        return None


# --- Carpeta de destino -------------------------------------------------------

# Carpetas del sistema en Linux: ahí no se guarda nada, aunque se pudiera escribir.
SYSTEM_ROOTS = frozenset(
    ["bin", "boot", "dev", "etc", "lib", "lib32", "lib64", "libx32", "proc", "root", "sbin", "sys", "usr",
     "var", "opt", "snap", "nix", "tmp"]
)  # fmt: skip


def is_within(path: Path, root: Path) -> bool:
    """¿`path` es `root` o está dentro? Sin distinguir mayúsculas donde el sistema no lo hace."""
    a, b = os.path.normcase(str(path)), os.path.normcase(str(root))
    return a == b or a.startswith(b.rstrip("\\/") + os.sep)


def folder_example() -> str:
    if IS_WINDOWS:
        return r"C:\Users\tu-usuario\Videos"
    return "/Users/tu-usuario/Movies" if IS_MAC else "/home/tu-usuario/Vídeos"


def check_folder(value: object) -> Path:
    """Una carpeta de destino pedida desde la extensión → ruta real, o `Invalid`.

    Quien la elige es el usuario (en el diálogo del sistema o escribiéndola), pero
    el aviso llega por la extensión, así que solo se acepta una carpeta corriente:
    nada oculto, que es donde viven la configuración y los arranques automáticos
    de los programas, y nada del sistema. No toca el disco.
    """
    if not isinstance(value, str) or not value.strip():
        raise Invalid("Falta la ruta de la carpeta")
    text = value.strip()
    if len(text) > MAX_PATH_LENGTH or CONTROL_RE.search(text):
        raise Invalid("Esa ruta no es válida")
    typed = Path(os.path.expanduser(text))
    if not typed.is_absolute():
        raise Invalid(f"Escribe la ruta completa de la carpeta, por ejemplo {folder_example()}")
    # Sin enlaces simbólicos ni «..»: se juzga la carpeta a la que de verdad se llega.
    folder = Path(os.path.realpath(typed))
    home = Path(os.path.realpath(Path.home()))
    inside_home = is_within(folder, home)
    below = folder.parts[len(home.parts) :] if inside_home else folder.parts[1:]
    if any(part.startswith(".") for part in below):
        raise Invalid("No se puede guardar en una carpeta oculta: elige una normal")

    system = Invalid("Esa carpeta es del sistema: elige una tuya (Vídeos, Documentos, un disco externo…)")
    if IS_WINDOWS:
        names = ("SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "APPDATA", "LOCALAPPDATA")
        for name in names:
            root = os.environ.get(name)
            if root and is_within(folder, Path(os.path.realpath(root))):
                raise system
    elif IS_MAC:
        if inside_home:
            if is_within(folder, home / "Library"):
                raise system
        elif not (len(folder.parts) > 2 and folder.parts[1] == "Volumes"):
            raise system
    elif not inside_home:
        top = folder.parts[1] if len(folder.parts) > 1 else ""
        on_media = len(folder.parts) > 3 and folder.parts[1:3] == ("run", "media")
        if not on_media and (not top or top in SYSTEM_ROOTS or top == "run"):
            raise system
    return folder


def prepare_folder(value: object) -> Path:
    """Valida la carpeta, la crea si no existe y comprueba que se puede escribir en ella."""
    folder = check_folder(value)
    if folder.exists() and not folder.is_dir():
        raise Invalid("Eso es un archivo, no una carpeta")
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise Invalid(f"No se pudo crear la carpeta: {error.strerror or error}") from error
    if not os.access(folder, os.W_OK | os.X_OK):
        raise Invalid("No tienes permiso para escribir en esa carpeta")
    return folder


# --- Validación -------------------------------------------------------------


def validate_url(value: object) -> str:
    if not isinstance(value, str) or not 0 < len(value) <= MAX_URL_LENGTH:
        raise Invalid("URL ausente o demasiado larga")
    if CONTROL_RE.search(value) or " " in value:
        raise Invalid("URL con caracteres no válidos")
    if not re.match(r"^https?://[^/\s]+", value, re.IGNORECASE):
        raise Invalid("Solo se admiten URLs http(s)")
    return value


def clean_header_value(value: object) -> str | None:
    if not isinstance(value, str) or not 0 < len(value) <= MAX_HEADER_LENGTH:
        return None
    return None if CONTROL_RE.search(value) else value


def sanitize_name(value: object) -> str:
    """Nombre de archivo seguro en cualquier sistema, sin extensión ni separadores de ruta."""
    text = value if isinstance(value, str) else ""
    text = CONTROL_RE.sub(" ", text)
    text = re.sub(r'[/\\:*?"<>|]', " ", text)
    # yt-dlp interpreta % en la plantilla de salida.
    text = text.replace("%", " ")
    # Sin guion inicial: un nombre así se confunde con una opción en cualquier comando.
    text = re.sub(r"\s+", " ", text).strip(" .").lstrip("-").strip(" .")
    while len(text.encode("utf-8")) > MAX_NAME_BYTES:
        text = text[:-1]
    text = text.strip(" .") or "video"
    # "CON", "NUL.algo"… no se pueden crear en Windows. Se evitan en todas partes:
    # un vídeo guardado en Linux puede acabar en una carpeta compartida.
    if text.split(".")[0].strip().upper() in WINDOWS_RESERVED:
        text = "_" + text
    return text


def unique_stem(out_dir: Path, stem: str, in_use: frozenset[str] | set[str] = frozenset()) -> str:
    """Evita pisar un archivo existente: yt-dlp lo daría por ya descargado."""
    candidate = stem
    counter = 2
    while candidate in in_use or any(out_dir.glob(glob_escape(candidate) + ".*")):
        candidate = f"{stem} ({counter})"
        counter += 1
    return candidate


_names_lock = threading.Lock()
_names_in_use: dict[str, set[str]] = {}


def reserve_stem(out_dir: Path, stem: str) -> str:
    """Elige un nombre libre y lo aparta.

    Mirar el disco no basta: dos descargas que arrancan a la vez verían las dos el
    nombre libre y escribirían sobre el mismo archivo.
    """
    with _names_lock:
        taken = _names_in_use.setdefault(str(out_dir), set())
        chosen = unique_stem(out_dir, stem, taken)
        taken.add(chosen)
        return chosen


def release_stem(out_dir: Path, stem: str) -> None:
    with _names_lock:
        _names_in_use.get(str(out_dir), set()).discard(stem)


def glob_escape(text: str) -> str:
    return re.sub(r"([*?\[\]])", r"[\1]", text)


PARTIAL_RE = re.compile(r"\.(part|ytdl)$|\.part-Frag\d+$")


def make_work_dir(out_dir: Path) -> Path:
    """Carpeta de trabajo de una descarga, dentro de la de destino.

    Ahí escribe yt-dlp y es lo único que el aislamiento le deja tocar: de la
    carpeta que eligió el usuario no ve nada más. En el destino solo aparece el
    archivo terminado, que se mueve de un golpe por estar en el mismo disco.
    """
    work = Path(tempfile.mkdtemp(prefix=f"{WORK_PREFIX}{os.getpid()}-", dir=out_dir))  # 0700
    if IS_WINDOWS:
        try:
            import ctypes

            ctypes.windll.kernel32.SetFileAttributesW(str(work), 0x2)  # oculta: en Windows el punto no basta
        except (OSError, AttributeError):
            pass
    return work


def purge_work(out_dir: Path) -> int:
    """Borra las carpetas de trabajo que dejó un ayudante que murió sin limpiar."""
    removed = 0
    try:
        entries = list(out_dir.iterdir())
    except OSError:
        return 0
    for entry in entries:
        match = WORK_DIR_RE.match(entry.name)
        if not match or not entry.is_dir() or entry.is_symlink():
            continue
        pid = int(match.group(1))
        if pid == os.getpid() or process_alive(pid):
            continue
        shutil.rmtree(entry, ignore_errors=True)
        removed += 1
    return removed


def finished_files(work: Path) -> list[Path]:
    """Archivos enteros que hay en la carpeta de trabajo: todo menos los trozos a medias."""
    try:
        return sorted(path for path in work.iterdir() if path.is_file() and not PARTIAL_RE.search(path.name))
    except OSError:
        return []


def place(source: Path, out_dir: Path, stem: str) -> Path:
    """Mueve un archivo terminado a la carpeta de destino sin pisar nada.

    `stem` es el nombre apartado para esta descarga; del archivo se conserva lo
    que venga detrás (la extensión, o `.es.vtt`).
    """
    tail = source.name[len(stem) :] if source.name.startswith(stem) else source.suffix
    target = out_dir / (stem + tail)
    counter = 2
    while target.exists():
        target = out_dir / f"{stem} ({counter}){tail}"
        counter += 1
    for attempt in range(5):
        try:
            os.replace(source, target)
            return target
        except PermissionError:
            # En Windows, un antivirus puede tener el archivo abierto un instante.
            if attempt == 4:
                raise
            time.sleep(0.4)
    return target


def netscape_cookies(cookies: object) -> str:
    """Cookies de la extensión → formato Netscape (el que lee yt-dlp)."""
    lines = ["# Netscape HTTP Cookie File"]
    if not isinstance(cookies, list):
        return "\n".join(lines) + "\n"
    for cookie in cookies[:MAX_COOKIES]:
        if not isinstance(cookie, dict):
            continue
        name, value = cookie.get("name"), cookie.get("value")
        domain, path = cookie.get("domain"), cookie.get("path") or "/"
        fields = (name, value, domain, path)
        if not all(isinstance(f, str) for f in fields) or not name or not domain:
            continue
        # El formato separa por tabuladores y líneas: una cookie que los traiga no se puede escribir.
        if any(re.search(r"[\t\r\n\x00]", f) for f in fields):
            continue
        host_only = bool(cookie.get("hostOnly"))
        if not host_only and not domain.startswith("."):
            domain = "." + domain
        expires = cookie.get("expirationDate")
        expiry = int(expires) if isinstance(expires, (int, float)) and expires > 0 else 0
        prefix = "#HttpOnly_" if cookie.get("httpOnly") else ""
        lines.append(
            "\t".join(
                [
                    prefix + domain,
                    "FALSE" if host_only else "TRUE",
                    path,
                    "TRUE" if cookie.get("secure") else "FALSE",
                    str(expiry),
                    name,
                    value,
                ]
            )
        )
    return "\n".join(lines) + "\n"


def audio_langs(value: object) -> list[str]:
    """Idiomas de audio preferidos ("es", "en-US"), en orden y sin repetir."""
    langs: list[str] = []
    if not isinstance(value, list):
        return langs
    for item in value:
        if isinstance(item, str) and SUB_LANG_RE.match(item) and item not in langs:
            langs.append(item)
    return langs[:MAX_AUDIO_LANGS]


def language_filters(langs: list[str]) -> list[str]:
    """Filtros de yt-dlp para cada idioma pedido, con su forma de tres letras si la tiene."""
    filters: list[str] = []
    for lang in langs:
        for code in (lang, *LANGUAGE_ALIASES.get(lang.lower(), ())):
            if f"[language^={code}]" not in filters:
                filters.append(f"[language^={code}]")
    return filters


def format_selector(max_height: object, langs: list[str] | tuple = ()) -> str:
    """Qué formatos coge yt-dlp: la mejor calidad que no pase del tope y, si se
    pide, la pista de audio en ese idioma. El idioma es una preferencia: si el
    vídeo no la trae, se baja con el audio que haya."""
    # bool es subclase de int en Python: se descarta aparte.
    capped = isinstance(max_height, int) and not isinstance(max_height, bool) and MIN_HEIGHT <= max_height <= MAX_HEIGHT
    cap = f"[height<=?{max_height}]" if capped else ""
    choices = [f"bv*{cap}+ba{wanted}" for wanted in language_filters(list(langs))]
    choices += [f"bv*{cap}+ba", f"b{cap}"] if capped else []
    choices += ["bv*+ba", "b"]
    return "/".join(choices)


def audio_selector(langs: list[str] | tuple = ()) -> str:
    return "/".join([f"ba{wanted}" for wanted in language_filters(list(langs))] + [AUDIO_SELECTOR])


def document_format(job: dict) -> str | None:
    """El formato del documento que se pide, o None si la petición es de vídeo."""
    spec = job.get("document")
    if spec is None:
        return None
    value = spec.get("format") if isinstance(spec, dict) else None
    if not isinstance(value, str) or value not in DOCUMENT_FORMATS:
        raise Invalid("Ese tipo de documento no se puede descargar")
    return value


def looks_like(kind: str, head: bytes) -> bool:
    """¿Empieza como un archivo de ese tipo?"""
    magic = DOCUMENT_FORMATS[kind]
    # Un PDF puede traer algo de relleno antes de su cabecera.
    return magic in head[:1024] if kind == "pdf" else head.startswith(magic)


def job_mode(job: dict) -> str:
    return "audio" if job.get("mode") == "audio" else "video"


def audio_format(job: dict) -> str:
    value = job.get("audioFormat")
    return value if isinstance(value, str) and value in AUDIO_FORMATS else AUDIO_FORMATS[0]


def container(job: dict) -> str:
    value = job.get("container")
    return value if isinstance(value, str) and value in CONTAINERS else CONTAINERS[0]


def subtitle_langs(value: object) -> list[str]:
    """Códigos de idioma válidos ("es", "pt-BR"), sin repetir. Lo demás se descarta."""
    langs: list[str] = []
    if not isinstance(value, list):
        return langs
    for item in value:
        # "all" es para yt-dlp una palabra clave (todos los idiomas), no un código.
        if isinstance(item, str) and SUB_LANG_RE.match(item) and item.lower() not in (*langs, "all"):
            langs.append(item.lower())
    return langs[:MAX_SUB_LANGS]


def build_command(config: dict, job: dict, cookie_file: str | None, stem: str, work_dir: Path | None = None) -> list[str]:
    """Línea de yt-dlp para un trabajo ya validado. Siempre lista, nunca cadena.

    `work_dir` es donde escribe: la carpeta de trabajo de esta descarga.
    """
    langs = audio_langs(job.get("audioLangs"))
    command = [
        config["ytDlp"],
        "--ignore-config",
        "--no-playlist",
        "--newline",
        # La salida se lee por una tubería: sin esto, en Windows saldría en la
        # codificación antigua del sistema y un nombre con tildes llegaría roto.
        "--encoding",
        "utf-8",
        "--progress",
        "--progress-template",
        PROGRESS_TEMPLATE,
        "--progress-template",
        POST_TEMPLATE,
        "--print",
        PLAN_TEMPLATE,
        "--print",
        "after_move:" + FILE_PREFIX + "%(filepath)s",
    ]
    if job_mode(job) == "audio":
        # Con el códec de origen igual al pedido (AAC → m4a), yt-dlp copia sin recodificar.
        command += ["-f", audio_selector(langs), "--extract-audio", "--audio-format", audio_format(job), "--audio-quality", "2"]
    else:
        box = container(job)
        command += ["-f", format_selector(job.get("maxHeight"), langs), "--merge-output-format", box]
        if box == "mkv":
            # MKV admite cualquier códec, así que se puede pedir siempre; con MP4
            # solo se une, porque reempaquetar un códec que no cabe haría fallar la descarga.
            command += ["--remux-video", "mkv"]
        langs = subtitle_langs(job.get("subtitles"))
        if langs:
            command += [
                "--write-subs",
                "--sub-langs",
                ",".join(f"{lang}.*" for lang in langs),
                "--embed-subs",
                # Un subtítulo que no baja no debe tumbar el vídeo.
                "--ignore-errors",
            ]
    command += [
        "--concurrent-fragments",
        "4",
        "--paths",
        str(work_dir if work_dir is not None else config["outDir"]),
        "--output",
        stem + ".%(ext)s",
    ]
    if config.get("ffmpeg"):
        command += ["--ffmpeg-location", config["ffmpeg"]]
    command += js_runtime_args(config.get("jsRuntime"))
    if cookie_file:
        command += ["--cookies", cookie_file]
    headers = job.get("headers") if isinstance(job.get("headers"), dict) else {}
    for key, canonical in ALLOWED_HEADERS.items():
        value = clean_header_value(headers.get(key))
        if value:
            command += ["--add-header", f"{canonical}:{value}"]
    user_agent = clean_header_value(headers.get("userAgent"))
    if user_agent:
        command += ["--user-agent", user_agent]
    command += ["--", job["url"]]
    return command


def parse_progress(line: str) -> dict | None:
    """Una línea OFFLOADER_PROGRESS → campos numéricos, o None si no cuadra."""
    parts = line[len(PROGRESS_PREFIX) :].strip().split("|")
    if len(parts) not in (8, 9):
        return None

    def number(text: str) -> float | None:
        try:
            return float(text)
        except ValueError:
            return None

    _status, downloaded, total, estimate, speed, eta, frag_index, frag_count = parts[:8]
    format_id = parts[8] if len(parts) == 9 and parts[8] not in ("", "NA") else None
    done, size = number(downloaded), number(total) or number(estimate)
    index, count = number(frag_index), number(frag_count)
    percent = None
    if count and index is not None and count > 0:
        # Con fragmentos, el tamaño total es una estimación que baila; cuentan los trozos.
        percent = min(100.0, 100.0 * index / count)
    elif done is not None and size:
        percent = min(100.0, 100.0 * done / size)
    return {
        "percent": None if percent is None else round(percent, 1),
        "downloadedBytes": None if done is None else int(done),
        "totalBytes": None if not size else int(size),
        "speed": number(speed),
        "eta": number(eta),
        # Qué parte se está bajando. No se le manda a la extensión: es para `Plan`.
        "formatId": format_id,
    }


class Plan:
    """Reparte el porcentaje entre las partes de una descarga.

    Muchos sitios sirven vídeo y audio por separado: yt-dlp baja uno, luego el
    otro, y cada uno va de 0 a 100. Aquí se convierte en un solo recorrido, y si
    se sabe cuánto pesa cada parte se reparte en proporción.
    """

    def __init__(self) -> None:
        self.weights: list[float] = [1.0]
        self.index = 0
        self.current: str | None = None
        self.best = 0.0

    def load(self, line: str) -> None:
        """Una línea OFFLOADER_PLAN: `id+id|[tamaños]|[tamaños aproximados]`."""
        fields = line[len(PLAN_PREFIX) :].strip().split("|")
        count = fields[0].count("+") + 1 if fields[0] not in ("", "NA") else 1
        weights = None
        for raw in fields[1:3]:
            try:
                sizes = json.loads(raw)
            except ValueError:
                continue
            usable = isinstance(sizes, list) and len(sizes) == count
            if usable and all(isinstance(s, (int, float)) and not isinstance(s, bool) and s > 0 for s in sizes):
                weights = [float(s) for s in sizes]
                break
        self.weights = weights or [1.0] * count

    def overall(self, format_id: str | None, percent: float | None) -> float | None:
        if percent is None:
            return None
        if format_id is not None and format_id != self.current:
            if self.current is not None:
                self.index = min(self.index + 1, len(self.weights) - 1)
            self.current = format_id
        before = sum(self.weights[: self.index])
        value = 100.0 * (before + self.weights[self.index] * percent / 100.0) / sum(self.weights)
        # Nunca hacia atrás: una barra que retrocede parece un fallo.
        self.best = max(self.best, min(100.0, value))
        return round(self.best, 1)


# --- Mensajería nativa ------------------------------------------------------

_write_lock = threading.Lock()


def read_message(stream) -> dict | None:
    """Lee un mensaje: 4 bytes de longitud (orden nativo) + JSON. None al cerrarse."""
    header = stream.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("=I", header)
    if length > MAX_MESSAGE_BYTES:
        raise Invalid("Mensaje demasiado grande")
    body = stream.read(length)
    if len(body) < length:
        return None
    message = json.loads(body.decode("utf-8"))
    if not isinstance(message, dict):
        raise Invalid("El mensaje no es un objeto")
    return message


def encode_message(message: dict) -> bytes:
    body = json.dumps(message, ensure_ascii=False).encode("utf-8")
    return struct.pack("=I", len(body)) + body


def send(message: dict) -> None:
    with _write_lock:
        try:
            sys.stdout.buffer.write(encode_message(message))
            sys.stdout.buffer.flush()
        except (BrokenPipeError, ValueError, OSError):
            pass  # El navegador ya cerró el puerto.


def binary_stdio() -> None:
    """En Windows la entrada y la salida tienen que ir en binario: un salto de línea
    traducido rompería el prefijo de longitud de los mensajes."""
    if not IS_WINDOWS:
        return
    import msvcrt  # solo existe en Windows

    for stream in (sys.stdin, sys.stdout):
        try:
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
        except (OSError, ValueError):
            pass


# --- Motor de JavaScript ------------------------------------------------------

JS_RUNTIMES = ("deno", "node", "bun", "qjs")


def find_js_runtime(sandboxed: bool) -> tuple[str, str] | None:
    """Motor de JavaScript que yt-dlp puede usar, como (nombre, ruta).

    YouTube lo necesita para ofrecer todas las calidades. Dentro del sandbox la
    carpeta personal no existe, así que uno instalado ahí (nvm, mise…) no vale.
    """
    home = str(Path.home()) + os.sep
    for name in JS_RUNTIMES:
        found = which(name)
        if not found:
            continue
        real = os.path.realpath(found)
        if sandboxed and (found.startswith(home) or real.startswith(home)):
            continue
        return name, found
    return None


def js_runtime_args(runtime: tuple[str, str] | None) -> list[str]:
    """yt-dlp solo activa deno por su cuenta; los demás hay que indicárselos."""
    if not runtime or runtime[0] == "deno":
        return []
    return ["--js-runtimes", f"{runtime[0]}:{runtime[1]}"]


# --- Carpeta privada y aislamiento -------------------------------------------

JOB_DIR_RE = re.compile(r"^job-(\d+)-")


def private_root() -> Path:
    """Carpeta privada (0700) donde viven las cookies mientras dura una descarga.

    En Linux se prefiere la carpeta de ejecución del usuario: es memoria (tmpfs),
    así que las cookies no llegan al disco, y solo él puede entrar. En macOS y
    Windows no existe: se usa la carpeta temporal del usuario, que también es solo suya.
    """
    override = os.environ.get("OFFLOADER_TMP")
    runtime = None if IS_WINDOWS or IS_MAC else os.environ.get("XDG_RUNTIME_DIR")
    if override:
        base = override
    elif runtime and os.path.isdir(runtime) and os.access(runtime, os.W_OK):
        base = runtime
    else:
        base = tempfile.gettempdir()
    root = Path(base) / "offloader"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    return root


def cookies_in_memory() -> bool:
    """¿La carpeta privada está en el tmpfs del usuario? Solo puede pasar en Linux."""
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if IS_WINDOWS or IS_MAC or not runtime or os.environ.get("OFFLOADER_TMP"):
        return False
    try:
        return Path(runtime).resolve() in private_root().resolve().parents
    except OSError:
        return False


def _windows_process_alive(pid: int) -> bool:
    # En Windows `os.kill(pid, 0)` no pregunta nada: manda una señal de consola.
    import ctypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel32.OpenProcess(0x1000, 0, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() == 5  # acceso denegado: existe, pero no es nuestro
    try:
        code = ctypes.c_ulong()
        return bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259  # STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def process_alive(pid: int) -> bool:
    if IS_WINDOWS:
        try:
            return _windows_process_alive(pid)
        except (OSError, AttributeError):
            return True  # ante la duda no se borra nada
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def purge_stale(root: Path) -> int:
    """Borra lo que dejó un ayudante que murió sin limpiar (p. ej. un kill -9)."""
    removed = 0
    for entry in root.iterdir():
        match = JOB_DIR_RE.match(entry.name)
        if not match:
            continue
        pid = int(match.group(1))
        if pid == os.getpid() or process_alive(pid):
            continue
        shutil.rmtree(entry, ignore_errors=True)
        removed += 1
    return removed


def under_home(path: str) -> bool:
    """¿Está dentro de la carpeta personal (y no es ella misma)?"""
    home = str(Path.home())
    roots = {home.rstrip(os.sep) + os.sep, os.path.realpath(home).rstrip(os.sep) + os.sep}
    return any(path.startswith(root) for root in roots)


def home_visible(tools: list) -> list[str]:
    """Lo que el aislamiento deja ver de la carpeta personal, en solo lectura.

    yt-dlp o ffmpeg pueden estar instalados ahí (con pipx, o un ejecutable suelto
    en ~/.local/bin), y dentro del sandbox la carpeta personal está tapada. Se
    destapa lo justo para poder ejecutarlos: el archivo del programa y, si es de
    un entorno virtual de Python, ese entorno. Nunca una carpeta de uso general
    (~/.local, ~/bin): ahí hay más cosas que el programa.
    """
    visible: list[str] = []
    for tool in tools:
        if not tool:
            continue
        real = os.path.realpath(tool)
        wanted = [tool] if under_home(tool) else []
        if under_home(real):
            launcher = Path(real)
            venv = launcher.parent.parent
            if launcher.parent.name == "bin" and (venv / "pyvenv.cfg").is_file() and under_home(str(venv)):
                wanted.append(str(venv))
            else:
                wanted.append(real)
        for path in wanted:
            if path not in visible:
                visible.append(path)
    return visible


HIDDEN_TOOL_HINT = (
    "yt-dlp está instalado dentro de tu carpeta personal de una forma que el aislamiento no puede usar. "
    "Instálalo con pipx o para todo el sistema (por ejemplo en /usr/local/bin) y reinicia el navegador."
)


def sandbox_command(
    bwrap: str, out_dir: Path | None, private_dir: str | None, visible: list[str] | tuple = ()
) -> list[str]:
    """Prefijo de bubblewrap para aislar a yt-dlp y ffmpeg (solo Linux).

    Dentro ven el sistema en solo lectura, no ven la carpeta personal ni la de
    ejecución (claves SSH, perfiles del navegador, sockets de sesión) y solo
    pueden escribir en `out_dir`, que es la carpeta de trabajo de la descarga:
    de la carpeta de destino del usuario no ven nada más. Si este ayudante
    muere, mueren. Sin `out_dir` no pueden escribir en ningún sitio: así se le
    pregunta la versión.
    `visible` es lo que se destapa de la carpeta personal, en solo lectura: los
    propios programas, si están instalados ahí (ver `home_visible`).
    """
    hidden = [str(Path.home())]
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if runtime:
        hidden.append(runtime)
    command = [
        bwrap,
        "--die-with-parent",
        "--unshare-user",
        "--unshare-ipc",
        "--unshare-pid",
        "--unshare-uts",
        "--unshare-cgroup-try",
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        "--proc", "/proc",
        "--tmpfs", "/tmp",
    ]  # fmt: skip
    for path in hidden:
        command += ["--tmpfs", path]
    for path in visible:
        command += ["--ro-bind", path, path]
    # Lo único escribible, montado encima de lo que se acaba de tapar.
    if out_dir is not None:
        command += ["--bind", str(out_dir), str(out_dir)]
    if private_dir:
        command += ["--bind", private_dir, private_dir]
    command += ["--chdir", str(out_dir) if out_dir is not None else "/", "--"]
    return command


def sandbox_usable(bwrap: str | None) -> bool:
    """Comprueba que bubblewrap arranca aquí (puede faltar o estar vetado por el sistema)."""
    if not bwrap:
        return False
    probe = shutil.which("true") or "/bin/true"
    try:
        result = subprocess.run(
            [bwrap, "--die-with-parent", "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/",
             "--dev", "/dev", "--proc", "/proc", "--", probe],  # fmt: skip
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


# --- Procesos ---------------------------------------------------------------


def spawn_options() -> dict:
    """Cómo lanzar un proceso para poder pararlo entero después, y sin abrir ventanas."""
    if IS_WINDOWS:
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW}
    return {"start_new_session": True}  # grupo propio


def quiet_options() -> dict:
    """Para un proceso corto: en Windows, que no parpadee una consola."""
    return {"creationflags": subprocess.CREATE_NO_WINDOW} if IS_WINDOWS else {}


def terminate_group(process: subprocess.Popen) -> None:
    """Para yt-dlp y lo que haya lanzado (ffmpeg). Primero por las buenas."""
    if IS_WINDOWS:
        # Windows no tiene grupos que señalar: taskkill recorre el árbol de procesos.
        taskkill = os.path.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "taskkill.exe")
        try:
            subprocess.run(
                [taskkill, "/PID", str(process.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=10,
                check=False,
                **quiet_options(),
            )
        except (OSError, subprocess.SubprocessError):
            pass
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        process.wait(timeout=4)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def parse_probe(text: str) -> dict:
    """Lo que cuenta `yt-dlp --verbose` de sí mismo: versión y si puede descifrar AES-128."""
    version = re.search(r"^\[debug\] yt-dlp version (?:\S+@)?(\S+)", text, re.MULTILINE)
    libraries = re.search(r"^\[debug\] Optional libraries: (.*)$", text, re.MULTILINE)
    return {
        "version": version.group(1) if version else None,
        "crypto": bool(re.search(r"\bCrypto(?:dome)?-", libraries.group(1))) if libraries else None,
    }


def probe_ytdlp(config: dict) -> dict:
    """Pregunta a yt-dlp, tal como correrá en una descarga, qué versión es y qué trae.

    Se le pregunta a él y no al Python de este script: en macOS (Homebrew) y en
    Windows (yt-dlp.exe) lleva su propio Python con sus propios módulos.
    """
    found = {"version": None, "crypto": None}
    if config.get("ytDlp"):
        command = [config["ytDlp"], "--ignore-config", "--verbose"]
        if config.get("sandboxed"):
            command = sandbox_command(config["bwrap"], None, None, config.get("visible", ())) + command
        try:
            result = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=PROBE_TIMEOUT,
                check=False,
                env=child_env(),
                **quiet_options(),
            )
            found = parse_probe(result.stdout or "")
        except (OSError, subprocess.SubprocessError):
            pass
    if found["crypto"] is None:
        found["crypto"] = crypto_available()
    return found


def reveal_command(target: Path) -> list[str] | None:
    """Con qué se enseña un archivo descargado en macOS y Linux. En Windows no hace falta comando."""
    folder = target if target.is_dir() else target.parent
    if IS_MAC:
        # -R lo selecciona en el Finder.
        return ["/usr/bin/open", "-R", str(target)] if target.is_file() else ["/usr/bin/open", str(folder)]
    opener = which("xdg-open")
    return [opener, str(folder)] if opener else None


# --- Turnos -------------------------------------------------------------------


class Slots:
    """Turnos de descarga: como mucho `limit` a la vez; las demás esperan por orden de llegada."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.active = 0
        self.waiting: list[object] = []
        self._cond = threading.Condition()

    def acquire(self, ticket: object, cancelled, on_wait=None) -> bool:
        """Espera el turno. Devuelve False si la descarga se canceló mientras esperaba."""
        with self._cond:
            self.waiting.append(ticket)
            told = False
            try:
                while not (self.active < self.limit and self.waiting[0] is ticket):
                    if cancelled():
                        return False
                    if on_wait and not told:
                        told = True
                        on_wait()
                    self._cond.wait(timeout=0.5)
                if cancelled():
                    return False
                self.active += 1
                return True
            finally:
                self.waiting.remove(ticket)
                self._cond.notify_all()

    def release(self) -> None:
        with self._cond:
            self.active = max(0, self.active - 1)
            self._cond.notify_all()


# --- Documentos ---------------------------------------------------------------
#
# Un documento (PDF, presentación…) no lo baja yt-dlp: lo baja este mismo script
# en un proceso aparte (`--fetch`), que en Linux corre dentro del mismo sandbox
# que yt-dlp. Así el ayudante, que es quien tiene la configuración y las cookies
# en memoria, sigue sin hablar nunca con Internet.

HTML_INSTEAD = (
    "El sitio respondió con una página web en vez del documento. "
    "Puede que no permita descargarlo o que haga falta iniciar sesión."
)
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")


class FetchError(Exception):
    """La descarga de un documento falló, con un mensaje para el usuario."""


def cookie_entries(path: object) -> list[dict]:
    """Lee el archivo de cookies que escribe `netscape_cookies`."""
    entries: list[dict] = []
    if not isinstance(path, str) or not path:
        return entries
    with open(path, encoding="utf-8") as handle:
        for raw in handle:
            line = raw.rstrip("\r\n")
            if line.startswith("#HttpOnly_"):
                line = line[len("#HttpOnly_") :]
            elif not line or line.startswith("#"):
                continue
            fields = line.split("\t")
            if len(fields) != 7:
                continue
            domain, subdomains, cookie_path, secure, expires, name, value = fields
            entries.append(
                {
                    "domain": domain.lstrip(".").lower(),
                    "hostOnly": subdomains != "TRUE",
                    "path": cookie_path or "/",
                    "secure": secure == "TRUE",
                    "expires": int(expires) if expires.isdigit() else 0,
                    "name": name,
                    "value": value,
                }
            )
    return entries


def _url_host(url: str) -> tuple[str, str, str]:
    """(esquema, host en minúsculas, ruta) de una URL."""
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    return parts.scheme.lower(), (parts.hostname or "").lower(), parts.path or "/"


def _domain_matches(host: str, domain: str, host_only: bool) -> bool:
    if host == domain:
        return True
    # Una IP no tiene subdominios.
    is_ip = bool(re.match(r"^[\d.]+$", host)) or ":" in host
    return not host_only and not is_ip and host.endswith("." + domain)


def cookie_header(entries: list[dict], url: str, now: float) -> str | None:
    """La cabecera `Cookie` para esa dirección, con las reglas de un navegador:
    dominio, ruta, `Secure` y caducidad. Se calcula en cada salto de una
    redirección: una cookie nunca acompaña a una dirección que no es la suya."""
    scheme, host, path = _url_host(url)
    secure_ok = scheme == "https" or host in LOCAL_HOSTS
    chosen = []
    for cookie in entries:
        if cookie["expires"] and cookie["expires"] < now:
            continue
        if cookie["secure"] and not secure_ok:
            continue
        if not _domain_matches(host, cookie["domain"], cookie["hostOnly"]):
            continue
        base = cookie["path"]
        if not (path == base or path.startswith(base if base.endswith("/") else base + "/")):
            continue
        chosen.append(cookie)
    chosen.sort(key=lambda cookie: -len(cookie["path"]))
    return "; ".join(f"{cookie['name']}={cookie['value']}" for cookie in chosen) or None


def remember_cookies(entries: list[dict], url: str, headers: list[str]) -> None:
    """Apunta las cookies que pone una respuesta (`Set-Cookie`), para el salto siguiente.

    Algunos sitios dan el permiso de descarga así, en mitad de una redirección.
    Un sitio solo puede poner cookies para sí mismo o para un dominio suyo.
    """
    _scheme, host, path = _url_host(url)
    for raw in headers:
        pieces = [piece.strip() for piece in raw.split(";")]
        name, separator, value = pieces[0].partition("=")
        name = name.strip()
        if not separator or not name or CONTROL_RE.search(pieces[0]):
            continue
        attributes = {}
        for piece in pieces[1:]:
            key, _sep, attribute = piece.partition("=")
            attributes[key.strip().lower()] = attribute.strip()
        domain = attributes.get("domain", "").lstrip(".").lower()
        if domain and not _domain_matches(host, domain, False):
            continue
        cookie_path = attributes.get("path", "")
        if not cookie_path.startswith("/"):
            cookie_path = path[: path.rfind("/")] or "/"
        entry = {
            "domain": domain or host,
            "hostOnly": not domain,
            "path": cookie_path,
            "secure": "secure" in attributes,
            "expires": 0,
            "name": name,
            "value": value.strip(),
        }
        same = lambda old: (old["name"], old["domain"], old["path"]) == (entry["name"], entry["domain"], entry["path"])  # noqa: E731
        entries[:] = [old for old in entries if not same(old)]
        age = attributes.get("max-age", "")
        if not (age.lstrip("-").isdigit() and int(age) <= 0):
            entries.append(entry)


def http_error_text(code: int) -> str:
    if code in (401, 403):
        return (
            f"El sitio no deja descargar este documento (HTTP {code}). "
            "Puede que haga falta iniciar sesión o que no permita descargarlo."
        )
    if code in (404, 410):
        return f"El documento ya no está en esa dirección (HTTP {code})."
    return f"El sitio respondió con un error (HTTP {code})."


def fetch_document(spec: dict, report) -> str:
    """Baja el documento que describe `spec` y devuelve la ruta donde quedó.

    Sigue las redirecciones a mano, solo a direcciones http(s), y comprueba que
    lo que llega es de verdad un archivo del tipo pedido antes de darlo por bueno.
    """
    import ssl
    import urllib.error
    import urllib.request
    from urllib.parse import urljoin

    try:
        url = validate_url(spec.get("url"))
        kind = spec.get("format")
        if kind not in DOCUMENT_FORMATS or not isinstance(spec.get("dest"), str):
            raise Invalid("Petición incompleta")
    except Invalid as error:
        raise FetchError(str(error)) from error
    dest = Path(spec["dest"])
    headers = spec.get("headers") if isinstance(spec.get("headers"), dict) else {}
    entries = cookie_entries(spec.get("cookies"))

    # Sin el manejador de redirecciones ni los de ftp:, file: o data: que trae el
    # abridor por defecto: cada salto pasa otra vez por `validate_url`.
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler(),
        urllib.request.HTTPHandler(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()),
        urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(),
    ):
        opener.add_handler(handler)

    response = None
    for _hop in range(MAX_REDIRECTS + 1):
        request = urllib.request.Request(url, method="GET")
        request.add_header("Accept", "*/*")
        request.add_header("Accept-Encoding", "identity")
        user_agent = clean_header_value(headers.get("userAgent"))
        if user_agent:
            request.add_header("User-Agent", user_agent)
        referer = clean_header_value(headers.get("referer"))
        if referer:
            request.add_header("Referer", referer)
        cookie = cookie_header(entries, url, time.time())
        if cookie:
            request.add_header("Cookie", cookie)
        try:
            response = opener.open(request, timeout=FETCH_TIMEOUT)
        except urllib.error.HTTPError as error:
            location = error.headers.get("Location")
            remember_cookies(entries, url, error.headers.get_all("Set-Cookie") or [])
            error.close()
            if error.code in (301, 302, 303, 307, 308) and location:
                try:
                    url = validate_url(urljoin(url, location.strip()))
                except Invalid as invalid:
                    raise FetchError("El sitio redirige a una dirección que no se puede descargar.") from invalid
                continue
            raise FetchError(http_error_text(error.code)) from error
        except ssl.SSLError as error:
            hint = " Si tu Python es el de python.org, ejecuta su «Install Certificates.command»." if IS_MAC else ""
            raise FetchError(f"No se pudo comprobar el certificado del sitio.{hint}") from error
        except (urllib.error.URLError, OSError, ValueError) as error:
            reason = getattr(error, "reason", None) or error
            if isinstance(reason, ssl.SSLError):
                hint = " Si tu Python es el de python.org, ejecuta su «Install Certificates.command»." if IS_MAC else ""
                raise FetchError(f"No se pudo comprobar el certificado del sitio.{hint}") from error
            raise FetchError(f"No se pudo conectar con el sitio ({reason}).") from error
        break
    else:
        raise FetchError("El sitio redirige demasiadas veces.")

    assert response is not None
    part = dest.with_name(dest.name + ".part")
    try:
        with response:
            content_type = (response.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if content_type in ("text/html", "application/xhtml+xml"):
                raise FetchError(HTML_INSTEAD)
            length = (response.headers.get("Content-Length") or "").strip()
            total = int(length) if length.isdigit() else None
            if total is not None and total > MAX_DOCUMENT_BYTES:
                raise FetchError("Ese archivo es demasiado grande para ser un documento.")
            done = 0
            checked = False
            pending = b""
            with open(part, "wb") as out:
                while True:
                    chunk = response.read1(64 * 1024)
                    if not checked:
                        # Lo primero que llega dice si es de verdad lo que se pidió.
                        pending += chunk
                        if chunk and len(pending) < 1024:
                            continue
                        if not looks_like(kind, pending):
                            raise FetchError(
                                HTML_INSTEAD
                                if pending.lstrip()[:1] == b"<"
                                else f"Lo que devolvió el sitio no es un archivo {kind.upper()}."
                            )
                        checked = True
                        chunk, pending = pending, b""
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    if done > MAX_DOCUMENT_BYTES:
                        raise FetchError("Ese archivo es demasiado grande para ser un documento.")
                    report(done, total)
            if total is not None and done < total:
                raise FetchError("La descarga se cortó antes de terminar.")
        os.replace(part, dest)
    except OSError as error:
        raise FetchError(f"La descarga se cortó ({error.strerror or error}).") from error
    finally:
        try:
            part.unlink()
        except OSError:
            pass
    return str(dest)


def fetch_main() -> int:
    """`--fetch`: baja un documento. Lo lanza este mismo ayudante.

    La petición llega por la entrada estándar (la dirección no queda a la vista
    en la lista de procesos) y el progreso sale con las mismas líneas que da
    yt-dlp, para que quien lo sigue no tenga que distinguir.
    """
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except (AttributeError, ValueError):
        pass
    started = time.monotonic()
    last = [0.0]

    def report(done: int, total: int | None) -> None:
        now = time.monotonic()
        if now - last[0] < 0.2 and done != total:
            return
        last[0] = now
        speed = done / max(now - started, 0.001)
        eta = (total - done) / speed if total and speed > 0 else "NA"
        print(f"{PROGRESS_PREFIX}downloading|{done}|{total if total else 'NA'}|NA|{speed:.0f}|{eta}|NA|NA|doc", flush=True)

    try:
        spec = json.loads(sys.stdin.buffer.read(MAX_MESSAGE_BYTES).decode("utf-8"))
        if not isinstance(spec, dict):
            raise ValueError("no es un objeto")
        path = fetch_document(spec, report)
    except FetchError as error:
        print(f"ERROR: {error}", flush=True)
        return 1
    except (ValueError, UnicodeDecodeError):
        print("ERROR: Petición ilegible", flush=True)
        return 1
    print(FILE_PREFIX + path, flush=True)
    return 0


SYSTEM_PYTHONS = ("/usr/bin/python3", "/usr/local/bin/python3", "/bin/python3")
NO_FETCH_HINT = (
    "Para descargar documentos de forma aislada hace falta un Python del sistema (/usr/bin/python3), "
    "y el del ayudante está en tu carpeta personal."
)


def own_script() -> str:
    return os.path.abspath(__file__)


def fetch_runner(config: dict) -> tuple[list[str], list[str]] | None:
    """Con qué se lanza `--fetch`: (orden, lo que el aislamiento tiene que dejar ver).

    Dentro del sandbox la carpeta personal está tapada: el script se destapa en
    solo lectura (es este mismo archivo) y, si el Python que lo ejecuta vive ahí
    (pyenv, mise…), se usa el del sistema. Sin ninguno, None.
    """
    script = own_script()
    python = sys.executable or ""
    if not config.get("sandboxed"):
        return ([python, "-I", script, "--fetch"], []) if python else None
    if not python or under_home(python) or under_home(os.path.realpath(python)):
        python = next((path for path in SYSTEM_PYTHONS if os.path.isfile(path) and os.access(path, os.X_OK)), "")
    if not python:
        return None
    visible = [script]
    real = os.path.realpath(script)
    if real != script:
        visible.append(real)
    return [python, "-I", script, "--fetch"], visible


# --- Diálogo para elegir carpeta ------------------------------------------------
#
# Una extensión no puede abrir el selector de carpetas del sistema: lo abre el
# ayudante. La ruta sale de lo que el usuario elige con sus manos, y aun así
# pasa por `check_folder` como cualquier otra.

PICK_TITLE = "Elige dónde guarda Offloader las descargas"
NO_PICKER_HINT = "En este equipo no hay con qué abrir el diálogo de carpetas. Escribe la ruta de la carpeta."

OSASCRIPT_PICK = (
    "on run argv",
    "set startFolder to POSIX file (item 1 of argv)",
    "set chosen to choose folder with prompt (item 2 of argv) default location startFolder",
    "return POSIX path of chosen",
    "end run",
)

# La carpeta inicial y el título van por variables de entorno, nunca dentro del texto de la orden.
POWERSHELL_PICK = "; ".join(
    [
        "Add-Type -AssemblyName System.Windows.Forms",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$dialog.Description = $env:OFFLOADER_PICK_TITLE",
        "$dialog.ShowNewFolderButton = $true",
        "if ($env:OFFLOADER_PICK_START -and (Test-Path -LiteralPath $env:OFFLOADER_PICK_START)) "
        "{ $dialog.SelectedPath = $env:OFFLOADER_PICK_START }",
        "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
        "if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) "
        "{ [Console]::Out.Write($dialog.SelectedPath); exit 0 }",
        "exit 1",
    ]
)

_tk_usable: bool | None = None


def tk_usable() -> bool:
    """¿Se puede cargar Tk? Que exista el módulo no basta: puede faltar su biblioteca."""
    global _tk_usable
    if _tk_usable is None:
        try:
            importlib.import_module("_tkinter")
            _tk_usable = importlib.util.find_spec("tkinter") is not None
        except Exception:  # noqa: BLE001 - cualquier fallo al cargarlo significa que no se puede usar
            _tk_usable = False
    return _tk_usable


def picker_commands(start: str) -> list[tuple[str, list[str]]]:
    """Formas de abrir el diálogo de carpetas en este equipo, de la preferida a la última."""
    own = [sys.executable, "-I", own_script(), "--pick"] if sys.executable else None
    found: list[tuple[str, list[str]]] = []
    if IS_WINDOWS:
        if own and tk_usable():
            found.append(("tk", own + ["tk", start]))
        root = os.environ.get("SystemRoot") or r"C:\Windows"
        powershell = os.path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        if os.path.isfile(powershell):
            found.append(("powershell", [powershell, "-NoProfile", "-NonInteractive", "-STA", "-Command", POWERSHELL_PICK]))
    elif IS_MAC:
        if os.path.isfile("/usr/bin/osascript"):
            script = [part for line in OSASCRIPT_PICK for part in ("-e", line)]
            found.append(("osascript", ["/usr/bin/osascript", *script, start, PICK_TITLE]))
        if own and tk_usable():
            found.append(("tk", own + ["tk", start]))
    else:
        if own and importlib.util.find_spec("gi") is not None:
            found.append(("portal", own + ["portal", start]))
        kde = "kde" in os.environ.get("XDG_CURRENT_DESKTOP", "").lower()
        for name in ("kdialog", "zenity", "qarma", "yad") if kde else ("zenity", "kdialog", "qarma", "yad"):
            tool = which(name)
            if not tool:
                continue
            if name == "kdialog":
                found.append((name, [tool, "--title", PICK_TITLE, "--getexistingdirectory", start]))
            elif name == "yad":
                found.append((name, [tool, "--file", "--directory", "--title", PICK_TITLE, "--filename", start + os.sep]))
            else:
                found.append((name, [tool, "--file-selection", "--directory", "--title", PICK_TITLE, "--filename", start + os.sep]))
        if own and tk_usable():
            found.append(("tk", own + ["tk", start]))
    # Para las pruebas: usar solo una de las formas.
    only = os.environ.get("OFFLOADER_PICKER")
    return [entry for entry in found if not only or entry[0] == only]


def picker_outcome(name: str, code: int, out: str, err: str) -> tuple[str, str]:
    """Lo que significa cómo terminó un diálogo: ("ok", ruta), ("cancelled", "") o ("unavailable", "")."""
    path = out.rstrip("\r\n")
    if code == 0:
        return ("ok", path) if path else ("cancelled", "")
    if name in ("portal", "tk", "powershell", "kdialog"):
        return ("cancelled", "") if code == 1 else ("unavailable", "")
    if name == "osascript":
        return ("cancelled", "") if "-128" in err else ("unavailable", "")
    # zenity y parecidos: 1 es «cancelar», pero también lo devuelven si no hay pantalla.
    if code in (1, 5, 252) and "display" not in err.lower():
        return "cancelled", ""
    return "unavailable", ""


def run_picker(start: str, heartbeat=None, holder: dict | None = None) -> tuple[str, str]:
    """Abre el diálogo de carpetas y espera a que el usuario elija.

    Prueba las formas disponibles hasta que una funciona. `heartbeat` se llama
    cada poco mientras el diálogo sigue abierto; `holder` recibe el proceso, para
    poder cerrarlo si el ayudante termina.
    """
    env = child_env()
    env["OFFLOADER_PICK_START"] = start
    env["OFFLOADER_PICK_TITLE"] = PICK_TITLE
    for name, command in picker_commands(start):
        try:
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                **quiet_options(),
            )
        except OSError:
            continue
        if holder is not None:
            holder["process"] = process
        deadline = time.monotonic() + PICK_TIMEOUT
        out = err = b""
        while True:
            try:
                out, err = process.communicate(timeout=HEARTBEAT_INTERVAL)
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() > deadline:
                    process.kill()
                    process.communicate()
                    return "cancelled", ""
                if heartbeat:
                    heartbeat()
        if holder is not None:
            holder["process"] = None
        outcome = picker_outcome(
            name, process.returncode, out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace")
        )
        if outcome[0] != "unavailable":
            return outcome
    return "unavailable", ""


def pick_portal(start: str) -> tuple[int, str]:
    """El selector de carpetas del escritorio, pedido a su portal (xdg-desktop-portal).

    Devuelve (código, ruta): 0 elegida, 1 cancelado, 3 no se pudo usar.
    """
    try:
        from gi.repository import Gio, GLib  # no es de la librería estándar: solo si está instalado

        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        token = "offloader" + os.urandom(6).hex()
        sender = bus.get_unique_name().lstrip(":").replace(".", "_")
        expected = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
        loop = GLib.MainLoop()
        result: dict = {"code": 2, "uris": []}

        def on_response(_bus, _sender, _path, _interface, _signal, parameters) -> None:
            code, values = parameters.unpack()
            result["code"] = code
            result["uris"] = list(values.get("uris") or [])
            loop.quit()

        def listen(path: str) -> None:
            bus.signal_subscribe(
                "org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response",
                path, None, Gio.DBusSignalFlags.NONE, on_response,
            )  # fmt: skip

        # Se escucha antes de pedir: la respuesta puede llegar enseguida.
        listen(expected)
        options = {
            "handle_token": GLib.Variant("s", token),
            "directory": GLib.Variant("b", True),
            "modal": GLib.Variant("b", True),
        }
        if start and os.path.isdir(start):
            options["current_folder"] = GLib.Variant("ay", os.fsencode(start) + b"\0")
        reply = bus.call_sync(
            "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.FileChooser", "OpenFile",
            GLib.Variant("(ssa{sv})", ("", PICK_TITLE, options)),
            GLib.VariantType("(o)"), Gio.DBusCallFlags.NONE, 30000, None,
        )  # fmt: skip
        handle = reply.unpack()[0]
        if handle != expected:
            listen(handle)  # portales antiguos devuelven otra ruta
        loop.run()
        if result["code"] == 1:
            return 1, ""
        if result["code"] != 0 or not result["uris"]:
            return 3, ""
        path = Gio.File.new_for_uri(result["uris"][0]).get_path()
        return (0, path) if path else (3, "")
    except Exception:  # noqa: BLE001 - sin gi, sin portal o sin sesión: se prueba otra forma
        return 3, ""


def pick_tk(start: str) -> tuple[int, str]:
    """El selector de carpetas de Tk, que en Windows y macOS es el del sistema."""
    try:
        import tkinter
        from tkinter import filedialog

        root = tkinter.Tk()
    except Exception:  # noqa: BLE001 - sin Tk o sin pantalla
        return 3, ""
    try:
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except tkinter.TclError:
            pass
        options = {"initialdir": start} if start and os.path.isdir(start) else {}
        chosen = filedialog.askdirectory(parent=root, title=PICK_TITLE, mustexist=False, **options)
    except Exception:  # noqa: BLE001
        return 3, ""
    finally:
        try:
            root.destroy()
        except Exception:  # noqa: BLE001
            pass
    return (0, os.path.normpath(chosen)) if chosen else (1, "")


def pick_main(args: list[str]) -> int:
    """`--pick portal|tk <carpeta inicial>`: abre el diálogo y escribe la carpeta elegida."""
    method = args[0] if args else ""
    start = args[1] if len(args) > 1 else ""
    code, path = pick_portal(start) if method == "portal" else pick_tk(start) if method == "tk" else (3, "")
    if code == 0:
        sys.stdout.buffer.write(path.encode("utf-8", errors="surrogateescape"))
        sys.stdout.buffer.flush()
    return code


# --- Descargas --------------------------------------------------------------


class Download(threading.Thread):
    def __init__(self, config: dict, job: dict, slots: Slots, document: str | None = None, fetcher=None):
        super().__init__(daemon=True)
        self.config = config
        self.job = job
        self.id: str = job["id"]
        # La carpeta es la de cuando se pidió: cambiarla después no mueve una descarga en marcha.
        self.out_dir: Path = config["outDir"]
        self.slots = slots
        #: Formato del documento, o None si es vídeo (lo baja yt-dlp).
        self.document = document
        self.fetcher = fetcher
        self.process: subprocess.Popen | None = None
        self.cancelled = False
        self._lock = threading.Lock()

    def cancel(self) -> None:
        with self._lock:
            self.cancelled = True
            process = self.process
        if process and process.poll() is None:
            terminate_group(process)

    def run(self) -> None:
        result: dict = {"type": "cancelled", "id": self.id}
        got_turn = False
        try:
            got_turn = self.slots.acquire(self, lambda: self.cancelled, self._queued)
            if got_turn:
                result = self._work()
        except Exception as error:  # noqa: BLE001 - cualquier fallo se le cuenta al usuario
            result = {"type": "error", "id": self.id, "message": f"No se pudo iniciar la descarga: {error}"}
        finally:
            if got_turn:
                self.slots.release()
        send(result)

    def _queued(self) -> None:
        # Solo se le dice a quien pidió cola: una extensión anterior no conoce este estado.
        if self.job.get("queue") is True:
            send({"type": "progress", "id": self.id, "stage": "queued"})

    def _command(self, cookie_file: str | None, stem: str, work: Path, private_dir: str | None) -> tuple[list[str], str | None]:
        """La orden que hace el trabajo y, si la hay, su entrada estándar."""
        visible = list(self.config.get("visible", ()))
        if self.document:
            assert self.fetcher is not None
            command, extra = self.fetcher
            command = list(command)
            visible += [path for path in extra if path not in visible]
            headers = self.job.get("headers") if isinstance(self.job.get("headers"), dict) else {}
            spec = {
                "url": self.job["url"],
                "format": self.document,
                "dest": str(work / f"{stem}.{self.document}"),
                "headers": {"referer": headers.get("referer"), "userAgent": headers.get("userAgent")},
                "cookies": cookie_file,
            }
            payload: str | None = json.dumps(spec, ensure_ascii=False)
        else:
            command = build_command(self.config, self.job, cookie_file, stem, work)
            payload = None
        if self.config.get("sandboxed"):
            command = sandbox_command(self.config["bwrap"], work, private_dir, visible) + command
        return command, payload

    def _work(self) -> dict:
        out_dir = self.out_dir
        private_dir = None
        work = None
        stem = None
        result: dict = {"type": "error", "id": self.id, "message": "La descarga no llegó a empezar"}
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            stem = reserve_stem(out_dir, sanitize_name(self.job.get("name")))
            work = make_work_dir(out_dir)

            cookie_file = None
            cookies = self.job.get("cookies")
            if isinstance(cookies, list) and cookies:
                private_dir = tempfile.mkdtemp(prefix=f"job-{os.getpid()}-", dir=private_root())  # 0700
                cookie_file = os.path.join(private_dir, "cookies.txt")
                fd = os.open(cookie_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(netscape_cookies(cookies))

            command, payload = self._command(cookie_file, stem, work, private_dir)
            with self._lock:
                if self.cancelled:
                    result = {"type": "cancelled", "id": self.id}
                else:
                    self.process = subprocess.Popen(
                        command,
                        stdin=subprocess.DEVNULL if payload is None else subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        env=child_env(),
                        **spawn_options(),
                    )
            if self.process:
                if payload is not None and self.process.stdin is not None:
                    try:
                        self.process.stdin.write(payload)
                        self.process.stdin.close()
                    except OSError:
                        pass  # murió al arrancar: lo dirá su código de salida
                result = self._follow(self.process, work, stem)
                if result["type"] == "done":
                    final = place(Path(result["path"]), out_dir, stem)
                    result = {"type": "done", "id": self.id, "path": str(final), "size": os.path.getsize(final)}
                elif result["type"] == "error":
                    # Si falló pero dejó algún archivo entero, puede seguir sirviendo: se conserva.
                    for leftover in finished_files(work):
                        place(leftover, out_dir, stem)
        except Exception as error:  # noqa: BLE001 - cualquier fallo se le cuenta al usuario
            result = {"type": "error", "id": self.id, "message": f"No se pudo completar la descarga: {error}"}
        finally:
            # Las cookies se borran ANTES de avisar del resultado: cuando la extensión
            # oye "done", "cancelled" o "error", el archivo ya no existe.
            if private_dir:
                shutil.rmtree(private_dir, ignore_errors=True)
            # Con la carpeta de trabajo se va todo lo que quedara a medias.
            if work:
                shutil.rmtree(work, ignore_errors=True)
            if stem:
                release_stem(out_dir, stem)
        return result

    def _follow(self, process: subprocess.Popen, work: Path, stem: str) -> dict:
        """Sigue al proceso mandando el progreso; devuelve el evento final sin enviarlo."""
        final_path = None
        last_error = None
        last_sent = 0.0
        stage = "downloading"
        needs_crypto = False
        plan = Plan()
        assert process.stdout is not None
        for raw in process.stdout:
            line = raw.rstrip("\r\n")
            now = time.monotonic()
            if DELEGATION_MARK in line:
                needs_crypto = True
                if self.job.get("cookies"):
                    # yt-dlp le pasaría las cookies a ffmpeg por línea de comandos, a la
                    # vista de otros procesos. Se para aquí y se le explica al usuario.
                    terminate_group(process)
                    break
            elif line.startswith(PLAN_PREFIX):
                plan.load(line)
            elif line.startswith(PROGRESS_PREFIX):
                progress = parse_progress(line)
                if progress:
                    format_id = progress.pop("formatId")
                    # El recuento de partes se lleva siempre, aunque esta línea no se envíe.
                    progress["percent"] = plan.overall(format_id, progress["percent"])
                    if now - last_sent >= PROGRESS_INTERVAL:
                        last_sent = now
                        send({"type": "progress", "id": self.id, "stage": "downloading", **progress})
            elif line.startswith(POST_PREFIX):
                if stage != "processing":
                    stage = "processing"
                    send({"type": "progress", "id": self.id, "stage": "processing", "percent": 100.0})
                    last_sent = now
            elif line.startswith(FILE_PREFIX):
                final_path = line[len(FILE_PREFIX) :].strip()
            elif line.startswith("ERROR:"):
                last_error = line[len("ERROR:") :].strip()
            if stage == "processing" and now - last_sent >= HEARTBEAT_INTERVAL:
                # Unir y remuxar puede tardar sin dar señales: esto mantiene vivo el background.
                last_sent = now
                send({"type": "progress", "id": self.id, "stage": "processing", "percent": 100.0})
        code = process.wait()

        if self.cancelled:
            return {"type": "cancelled", "id": self.id}
        told = bool(final_path and os.path.isfile(final_path))
        # Si dijo dónde dejó el archivo y está, terminó: lo que fallara después
        # (un subtítulo que no bajó) no le quita al usuario su vídeo.
        if code == 0 or told:
            if not told:
                # No dijo la ruta, o llegó ilegible: se busca por el nombre apartado.
                found = [path for path in finished_files(work) if path.name.startswith(stem + ".")]
                final_path = str(found[0]) if found else None
            if final_path:
                return {"type": "done", "id": self.id, "path": final_path, "size": os.path.getsize(final_path)}
            last_error = last_error or "La descarga terminó sin dejar ningún archivo"
        tool = "La descarga del documento" if self.document else "yt-dlp"
        return {"type": "error", "id": self.id, "message": explain_failure(last_error, code, needs_crypto, tool)}


class Host:
    def __init__(self) -> None:
        self.config = load_config()
        self.config["sandboxed"] = bool(self.config["sandbox"] and sandbox_usable(self.config["bwrap"]))
        self.config["visible"] = (
            home_visible([self.config["ytDlp"], self.config["ffmpeg"]]) if self.config["sandboxed"] else []
        )
        self.config["jsRuntime"] = find_js_runtime(self.config["sandboxed"])
        self.fetcher = fetch_runner(self.config)
        self.slots = Slots(MAX_ACTIVE_DOWNLOADS)
        self.downloads: dict[str, Download] = {}
        self._probe: dict | None = None
        self._pick_lock = threading.Lock()
        self._picking = False
        self._picker: dict = {"process": None}
        try:
            purge_stale(private_root())
        except OSError:
            pass  # Sin carpeta privada no hay restos que limpiar; la descarga lo dirá si falla.
        purge_work(self.config["outDir"])

    def probe(self) -> dict:
        """Versión y capacidades de yt-dlp. Tarda en torno a un segundo: una vez por proceso."""
        if self._probe is None:
            self._probe = probe_ytdlp(self.config)
        return self._probe

    def tool_hidden(self) -> bool:
        """yt-dlp existe, pero aislado no arranca: está en la carpeta personal y no basta con destaparlo."""
        tool = self.config["ytDlp"]
        return bool(
            tool
            and self.config["sandboxed"]
            and self.probe()["version"] is None
            and (under_home(tool) or under_home(os.path.realpath(tool)))
        )

    def folder_state(self) -> dict:
        """Dónde se guarda, dónde se guardaba antes y cuánto sitio queda."""
        out_dir = self.config["outDir"]
        return {
            "outDir": str(out_dir),
            "recentDirs": [str(item) for item in self.config["recentDirs"]],
            "freeBytes": free_bytes(out_dir),
        }

    def status(self) -> dict:
        probe = self.probe()
        return {
            "type": "pong",
            "version": VERSION,
            "platform": platform_name(),
            "features": list(FEATURES),
            "ytDlp": probe["version"],
            "ffmpeg": bool(self.config["ffmpeg"]),
            "crypto": bool(probe["crypto"]),
            "sandbox": bool(self.config["sandboxed"]),
            "cookiesInMemory": cookies_in_memory(),
            "jsRuntime": self.config["jsRuntime"][0] if self.config["jsRuntime"] else None,
            **self.folder_state(),
            # Hay con qué abrir el diálogo de carpetas del sistema.
            "picker": bool(picker_commands("")),
            # Solo cuando hay algo que arreglar y se sabe qué es.
            **({"problem": HIDDEN_TOOL_HINT} if self.tool_hidden() else {}),
        }

    def handle(self, message: dict) -> None:
        kind = message.get("type")
        if kind == "ping":
            send(self.status())
        elif kind == "download":
            self.start(message)
        elif kind == "cancel":
            download = self.downloads.get(str(message.get("id")))
            if download:
                download.cancel()
        elif kind == "reveal":
            self.reveal(message.get("path"))
        elif kind == "set-folder":
            self.set_folder(message)
        elif kind == "pick-folder":
            self.pick_folder(message)
        else:
            raise Invalid(f"Tipo de mensaje desconocido: {kind!r}")

    def start(self, message: dict) -> None:
        job_id = message.get("id")
        if not isinstance(job_id, str) or not ID_RE.match(job_id):
            raise Invalid("Identificador de descarga no válido")
        try:
            message["url"] = validate_url(message.get("url"))
            document = document_format(message)
            if document:
                if self.fetcher is None:
                    raise Invalid(NO_FETCH_HINT)
            else:
                if not self.config["ytDlp"]:
                    raise Invalid("No se encuentra yt-dlp en este equipo")
                if self.tool_hidden():
                    raise Invalid(HIDDEN_TOOL_HINT)
                if job_mode(message) == "audio" and not self.config["ffmpeg"]:
                    raise Invalid("Para guardar solo el audio hace falta ffmpeg, y no está en este equipo")
            self.downloads = {k: d for k, d in self.downloads.items() if d.is_alive()}
            if job_id in self.downloads:
                raise Invalid("Esa descarga ya está en marcha")
            # Sin pedir cola, la cuarta se rechaza, como siempre. Con cola, espera su turno.
            if message.get("queue") is True:
                if len(self.downloads) >= MAX_ACTIVE_DOWNLOADS + MAX_QUEUED_DOWNLOADS:
                    raise Invalid("Hay demasiadas descargas en cola; espera a que acaben algunas")
            elif len(self.downloads) >= MAX_ACTIVE_DOWNLOADS:
                raise Invalid(f"Ya hay {MAX_ACTIVE_DOWNLOADS} descargas en marcha; espera a que acabe alguna")
        except Invalid as error:
            send({"type": "error", "id": job_id, "message": str(error)})
            return
        download = Download(self.config, message, self.slots, document, self.fetcher)
        self.downloads[job_id] = download
        download.start()

    # --- Carpeta de destino ---

    def use_folder(self, value: object) -> None:
        """Pasa a guardar en esa carpeta y lo apunta en la configuración. `Invalid` si no vale."""
        folder = prepare_folder(value)
        current = self.config["outDir"]
        same = lambda a, b: os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))  # noqa: E731
        if same(folder, current):
            return
        recent: list[Path] = []
        for item in [current, *self.config["recentDirs"]]:
            if not same(item, folder) and not any(same(item, kept) for kept in recent):
                recent.append(Path(item))
        recent = recent[:MAX_RECENT_DIRS]
        try:
            save_folder(folder, recent)
        except OSError as error:
            raise Invalid(f"No se pudo guardar la configuración: {error.strerror or error}") from error
        self.config["outDir"] = folder
        self.config["recentDirs"] = recent
        purge_work(folder)

    def _folder_request(self, message: dict) -> str:
        request_id = message.get("id")
        if not isinstance(request_id, str) or not ID_RE.match(request_id):
            raise Invalid("Identificador de petición no válido")
        return request_id

    def _folder_reply(self, request_id: str, **extra) -> None:
        send({"type": "folder", "id": request_id, **self.folder_state(), **extra})

    def set_folder(self, message: dict) -> None:
        request_id = self._folder_request(message)
        try:
            self.use_folder(message.get("path"))
        except Invalid as error:
            self._folder_reply(request_id, ok=False, error=str(error))
            return
        self._folder_reply(request_id, ok=True)

    def pick_folder(self, message: dict) -> None:
        request_id = self._folder_request(message)
        with self._pick_lock:
            if self._picking:
                self._folder_reply(request_id, ok=False, error="Ya hay un diálogo de carpeta abierto.")
                return
            self._picking = True
        threading.Thread(target=self._pick, args=(request_id,), daemon=True).start()

    def _pick(self, request_id: str) -> None:
        try:
            start = self.config["outDir"]
            while not start.is_dir() and start.parent != start:
                start = start.parent
            # Mientras el diálogo está abierto se avisa cada poco: mantiene vivo al background.
            outcome, chosen = run_picker(str(start), lambda: send({"type": "waiting", "id": request_id}), self._picker)
            if outcome == "ok":
                try:
                    self.use_folder(chosen)
                    self._folder_reply(request_id, ok=True)
                except Invalid as error:
                    self._folder_reply(request_id, ok=False, error=str(error))
            elif outcome == "cancelled":
                self._folder_reply(request_id, ok=False, cancelled=True)
            else:
                self._folder_reply(request_id, ok=False, error=NO_PICKER_HINT)
        except Exception as error:  # noqa: BLE001 - que un fallo aquí no deje la petición sin respuesta
            self._folder_reply(request_id, ok=False, error=f"No se pudo abrir el diálogo de carpetas: {error}")
        finally:
            with self._pick_lock:
                self._picking = False

    def reveal(self, path: object) -> None:
        """Enseña un archivo descargado en su carpeta, solo si está en una carpeta de destino.

        Vale la de ahora y las anteriores: lo que se bajó antes de cambiarla sigue donde estaba.
        """
        if not isinstance(path, str):
            return
        try:
            target = Path(path).resolve()
            roots = [Path(item).resolve() for item in (self.config["outDir"], *self.config["recentDirs"])]
        except OSError:
            return
        if not any(target == root or root in target.parents for root in roots):
            return
        try:
            if IS_WINDOWS:
                # Abre la carpeta en el Explorador, sin componer ninguna línea de comandos.
                os.startfile(str(target if target.is_dir() else target.parent))  # noqa: S606
                return
            command = reveal_command(target)
            if command:
                subprocess.Popen(
                    command,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
        except OSError:
            pass  # No poder abrir la carpeta no es motivo para tumbar el ayudante.

    def shutdown(self) -> None:
        picker = self._picker.get("process")
        if picker and picker.poll() is None:
            try:
                picker.kill()
            except OSError:
                pass
        for download in self.downloads.values():
            download.cancel()
        for download in self.downloads.values():
            download.join(timeout=6)


def caller_allowed(argv: list[str]) -> bool:
    """El navegador pasa quién llama. Lanzado a mano (sin argumentos) se permite, para pruebas."""
    if len(argv) <= 1:
        return True
    return any(arg in ALLOWED_CALLERS for arg in argv[1:])


def check() -> int:
    """`--check`: qué ha encontrado el ayudante en este equipo, para leerlo en una terminal."""
    try:
        sys.stdout.reconfigure(errors="replace")  # una consola antigua de Windows no pinta todo
    except (AttributeError, ValueError):
        pass
    host = Host()
    status = host.status()
    config = host.config
    missing = "NO ENCONTRADO"
    runtime = config["jsRuntime"]
    tool = config["ytDlp"]
    version = status["ytDlp"] or "versión desconocida"
    python = sys.version.split()[0]
    if status["sandbox"]:
        isolation = "sí (bubblewrap)"
    elif IS_WINDOWS or IS_MAC:
        isolation = "no (solo existe en Linux)"
    else:
        isolation = "no" if config["bwrap"] else "no (falta bubblewrap)"
    pickers = [name for name, _command in picker_commands("")]
    lines = [
        f"Offloader, ayudante local {VERSION} ({status['platform']}, Python {python})",
        f"  Configuración:       {config_path()}",
        f"  Carpeta de destino:  {config['outDir']}",
        "  Elegir carpeta:      "
        + (f"con el diálogo del sistema ({', '.join(pickers)})" if pickers else "escribiendo la ruta (no hay diálogo)"),
        "  yt-dlp:              " + (f"{version} ({tool})" if tool else missing),
        "  ffmpeg:              " + (config["ffmpeg"] or missing),
        "  Documentos:          " + ("sí" if host.fetcher else "no (" + NO_FETCH_HINT + ")"),
        "  Descifrado AES-128:  " + ("sí" if status["crypto"] else "no (falta pycryptodomex)"),
        "  Motor de JavaScript: "
        + (f"{runtime[0]} ({runtime[1]})" if runtime else "ninguno (YouTube puede ofrecer menos calidades)"),
        "  Aislamiento:         " + isolation,
    ]
    if host.tool_hidden():
        lines.append("  AVISO: " + HIDDEN_TOOL_HINT)
    print("\n".join(lines))
    return 0 if config["ytDlp"] and config["ffmpeg"] and not host.tool_hidden() else 1


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv if argv is None else argv
    if "--version" in argv[1:]:
        print(VERSION)
        return 0
    if "--check" in argv[1:]:
        return check()
    # Modos internos: los lanza este mismo script, nunca el navegador.
    if argv[1:2] == ["--fetch"]:
        return fetch_main()
    if argv[1:2] == ["--pick"]:
        return pick_main(argv[2:])
    if not caller_allowed(argv):
        return 2
    binary_stdio()
    host = Host()
    signal.signal(signal.SIGTERM, lambda *_: (host.shutdown(), sys.exit(0)))
    try:
        while True:
            try:
                message = read_message(sys.stdin.buffer)
            except Invalid as error:
                send({"type": "error", "message": str(error)})
                break
            except ValueError:
                send({"type": "error", "message": "Mensaje ilegible"})
                break
            if message is None:
                break  # El navegador cerró el puerto.
            try:
                host.handle(message)
            except Invalid as error:
                send({"type": "error", "id": message.get("id"), "message": str(error)})
    finally:
        host.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
