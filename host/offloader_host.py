#!/usr/bin/env python3
"""Ayudante local de Offloader (native messaging host).

La extensión le manda por stdin qué descargar y él lanza yt-dlp. Solo usa la
librería estándar y funciona en Linux, macOS y Windows (Python 3.9 o posterior).

Reglas que este archivo no debe romper (ver CLAUDE.md):
  - Nunca se lanza una shell: los procesos van con lista de argumentos y `--`
    antes de la URL.
  - Todo lo que llega de la extensión se valida antes de usarse.
  - Las cookies se escriben en un archivo temporal 0600 y se borran al acabar.
    No se registran en ningún sitio.
  - La carpeta de destino la decide la configuración local, nunca la extensión.

A mano:
  offloader_host.py --check     dice qué ha encontrado en este equipo
  offloader_host.py --version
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

VERSION = "0.2.0"
HOST_NAME = "com.offloader.host"
ALLOWED_CALLERS = (
    "offloader@offloader.local",  # Firefox y derivados
    "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/",  # Chromium y derivados
)
# Lo que este ayudante sabe hacer además de bajar vídeo. La extensión lo mira
# antes de pedirlo: uno antiguo no lo anuncia y ella no se lo pide.
FEATURES = ("audio", "container", "subtitles")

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
MAX_SUB_LANGS = 6
PROGRESS_INTERVAL = 0.3
HEARTBEAT_INTERVAL = 2.0
PROBE_TIMEOUT = 30

ALLOWED_HEADERS = {"referer": "Referer", "origin": "Origin"}
MIN_HEIGHT, MAX_HEIGHT = 100, 4320
AUDIO_FORMATS = ("mp3", "m4a", "opus")
CONTAINERS = ("mp4", "mkv")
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


def explain_failure(last_error: str | None, code: int, needs_crypto: bool) -> str:
    """Mensaje para el usuario cuando yt-dlp termina mal."""
    if needs_crypto:
        return crypto_hint()
    return (last_error or f"yt-dlp terminó con código {code}")[:600]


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
    return {
        "outDir": Path(out_dir).expanduser() if isinstance(out_dir, str) and out_dir else default_out_dir(),
        "ytDlp": tool("ytDlp", "yt-dlp"),
        "ffmpeg": tool("ffmpeg", "ffmpeg"),
        "bwrap": None if IS_WINDOWS or IS_MAC else tool("bwrap", "bwrap"),
        # El aislamiento se usa siempre que se pueda; "sandbox": false en la configuración lo apaga.
        "sandbox": data.get("sandbox") is not False,
    }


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


def cleanup_leftovers(out_dir: Path, stem: str, everything: bool) -> int:
    """Borra lo que una descarga dejó a medias.

    El nombre se apartó para esta descarga y no existía antes, así que todo lo que
    empiece por él es suyo. Cancelada, se borra todo; si falló, solo los trozos
    (`.part`, `.ytdl`): un archivo entero puede seguir sirviendo.
    """
    removed = 0
    try:
        leftovers = list(out_dir.glob(glob_escape(stem) + ".*"))
    except OSError:
        return 0
    for leftover in leftovers:
        if not everything and not PARTIAL_RE.search(leftover.name):
            continue
        try:
            if leftover.is_file():
                leftover.unlink()
                removed += 1
        except OSError:
            pass
    return removed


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


def format_selector(max_height: object) -> str:
    # bool es subclase de int en Python: se descarta aparte.
    if isinstance(max_height, int) and not isinstance(max_height, bool) and MIN_HEIGHT <= max_height <= MAX_HEIGHT:
        return f"bv*[height<=?{max_height}]+ba/b[height<=?{max_height}]/bv*+ba/b"
    return "bv*+ba/b"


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


def build_command(config: dict, job: dict, cookie_file: str | None, stem: str) -> list[str]:
    """Línea de yt-dlp para un trabajo ya validado. Siempre lista, nunca cadena."""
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
        command += ["-f", AUDIO_SELECTOR, "--extract-audio", "--audio-format", audio_format(job), "--audio-quality", "2"]
    else:
        box = container(job)
        command += ["-f", format_selector(job.get("maxHeight")), "--merge-output-format", box]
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
        str(config["outDir"]),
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
    pueden escribir en la carpeta de destino. Si este ayudante muere, mueren.
    Sin `out_dir` no pueden escribir en ningún sitio: así se le pregunta la versión.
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


# --- Descargas --------------------------------------------------------------


class Download(threading.Thread):
    def __init__(self, config: dict, job: dict):
        super().__init__(daemon=True)
        self.config = config
        self.job = job
        self.id: str = job["id"]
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
        out_dir: Path = self.config["outDir"]
        private_dir = None
        stem = None
        started = False
        result: dict = {"type": "error", "id": self.id, "message": "La descarga no llegó a empezar"}
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            stem = reserve_stem(out_dir, sanitize_name(self.job.get("name")))

            cookie_file = None
            cookies = self.job.get("cookies")
            if isinstance(cookies, list) and cookies:
                private_dir = tempfile.mkdtemp(prefix=f"job-{os.getpid()}-", dir=private_root())  # 0700
                cookie_file = os.path.join(private_dir, "cookies.txt")
                fd = os.open(cookie_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(netscape_cookies(cookies))

            command = build_command(self.config, self.job, cookie_file, stem)
            if self.config.get("sandboxed"):
                command = sandbox_command(self.config["bwrap"], out_dir, private_dir, self.config.get("visible", ())) + command
            with self._lock:
                if self.cancelled:
                    result = {"type": "cancelled", "id": self.id}
                else:
                    self.process = subprocess.Popen(
                        command,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        env=child_env(),
                        **spawn_options(),
                    )
                    started = True
            if self.process:
                result = self._follow(self.process, out_dir, stem)
        except Exception as error:  # noqa: BLE001 - cualquier fallo se le cuenta al usuario
            result = {"type": "error", "id": self.id, "message": f"No se pudo iniciar la descarga: {error}"}
        finally:
            # Las cookies se borran ANTES de avisar del resultado: cuando la extensión
            # oye "done", "cancelled" o "error", el archivo ya no existe.
            if private_dir:
                shutil.rmtree(private_dir, ignore_errors=True)
            if stem:
                if started and result.get("type") != "done":
                    cleanup_leftovers(out_dir, stem, everything=result.get("type") == "cancelled")
                release_stem(out_dir, stem)
        send(result)

    def _follow(self, process: subprocess.Popen, out_dir: Path, stem: str) -> dict:
        """Sigue a yt-dlp mandando el progreso; devuelve el evento final sin enviarlo."""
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
        if code == 0:
            if not (final_path and os.path.isfile(final_path)):
                # yt-dlp no dijo la ruta, o llegó ilegible: se busca por el nombre apartado.
                found = sorted(
                    path
                    for path in out_dir.glob(glob_escape(stem) + ".*")
                    if path.is_file() and not PARTIAL_RE.search(path.name)
                )
                final_path = str(found[0]) if found else None
            if final_path:
                return {"type": "done", "id": self.id, "path": final_path, "size": os.path.getsize(final_path)}
            last_error = last_error or "yt-dlp terminó sin dejar ningún archivo"
        return {"type": "error", "id": self.id, "message": explain_failure(last_error, code, needs_crypto)}


class Host:
    def __init__(self) -> None:
        self.config = load_config()
        self.config["sandboxed"] = bool(self.config["sandbox"] and sandbox_usable(self.config["bwrap"]))
        self.config["visible"] = (
            home_visible([self.config["ytDlp"], self.config["ffmpeg"]]) if self.config["sandboxed"] else []
        )
        self.config["jsRuntime"] = find_js_runtime(self.config["sandboxed"])
        self.downloads: dict[str, Download] = {}
        self._probe: dict | None = None
        try:
            purge_stale(private_root())
        except OSError:
            pass  # Sin carpeta privada no hay restos que limpiar; la descarga lo dirá si falla.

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
            "outDir": str(self.config["outDir"]),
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
        else:
            raise Invalid(f"Tipo de mensaje desconocido: {kind!r}")

    def start(self, message: dict) -> None:
        job_id = message.get("id")
        if not isinstance(job_id, str) or not ID_RE.match(job_id):
            raise Invalid("Identificador de descarga no válido")
        try:
            message["url"] = validate_url(message.get("url"))
            if not self.config["ytDlp"]:
                raise Invalid("No se encuentra yt-dlp en este equipo")
            if self.tool_hidden():
                raise Invalid(HIDDEN_TOOL_HINT)
            if job_mode(message) == "audio" and not self.config["ffmpeg"]:
                raise Invalid("Para guardar solo el audio hace falta ffmpeg, y no está en este equipo")
            self.downloads = {k: d for k, d in self.downloads.items() if d.is_alive()}
            if job_id in self.downloads:
                raise Invalid("Esa descarga ya está en marcha")
            if len(self.downloads) >= MAX_ACTIVE_DOWNLOADS:
                raise Invalid(f"Ya hay {MAX_ACTIVE_DOWNLOADS} descargas en marcha; espera a que acabe alguna")
        except Invalid as error:
            send({"type": "error", "id": job_id, "message": str(error)})
            return
        download = Download(self.config, message)
        self.downloads[job_id] = download
        download.start()

    def reveal(self, path: object) -> None:
        """Enseña un archivo descargado en su carpeta, solo si está dentro del destino."""
        if not isinstance(path, str):
            return
        try:
            target = Path(path).resolve()
            out_dir = self.config["outDir"].resolve()
        except OSError:
            return
        if target != out_dir and out_dir not in target.parents:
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
    lines = [
        f"Offloader, ayudante local {VERSION} ({status['platform']}, Python {python})",
        f"  Configuración:       {config_path()}",
        f"  Carpeta de destino:  {config['outDir']}",
        "  yt-dlp:              " + (f"{version} ({tool})" if tool else missing),
        "  ffmpeg:              " + (config["ffmpeg"] or missing),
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
