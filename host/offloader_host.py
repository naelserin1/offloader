#!/usr/bin/env python3
"""Ayudante local de Offloader (native messaging host).

La extensión le manda por stdin qué descargar y él lanza yt-dlp. Solo usa la
librería estándar.

Reglas que este archivo no debe romper (ver CLAUDE.md):
  - Nunca se lanza una shell: los procesos van con lista de argumentos y `--`
    antes de la URL.
  - Todo lo que llega de la extensión se valida antes de usarse.
  - Las cookies se escriben en un archivo temporal 0600 y se borran al acabar.
    No se registran en ningún sitio.
  - La carpeta de destino la decide la configuración local, nunca la extensión.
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

VERSION = "0.1.0"
HOST_NAME = "com.offloader.host"
ALLOWED_CALLERS = (
    "offloader@offloader.local",  # Firefox
    "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/",  # Chromium
)

MAX_MESSAGE_BYTES = 8 * 1024 * 1024
MAX_URL_LENGTH = 8192
MAX_HEADER_LENGTH = 4096
MAX_COOKIES = 300
MAX_NAME_BYTES = 180
MAX_ACTIVE_DOWNLOADS = 3
PROGRESS_INTERVAL = 0.3
HEARTBEAT_INTERVAL = 2.0

ALLOWED_HEADERS = {"referer": "Referer", "origin": "Origin"}
MIN_HEIGHT, MAX_HEIGHT = 100, 4320
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")

PROGRESS_PREFIX = "OFFLOADER_PROGRESS "
POST_PREFIX = "OFFLOADER_POST "
FILE_PREFIX = "OFFLOADER_FILE "
PROGRESS_TEMPLATE = (
    "download:" + PROGRESS_PREFIX + "%(progress.status)s|%(progress.downloaded_bytes)s|"
    "%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|"
    "%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s"
)
POST_TEMPLATE = "postprocess:" + POST_PREFIX + "%(progress.status)s|%(progress.postprocessor)s"


CRYPTO_HINT = (
    "Este vídeo va cifrado (AES-128) y para descargarlo hace falta el módulo pycryptodomex. "
    "Instálalo con: sudo pacman -S python-pycryptodomex"
)
# Lo que avisa yt-dlp cuando, por no tener con qué descifrar, le pasa el trabajo a ffmpeg.
DELEGATION_MARK = "pycryptodomex is not available"


class Invalid(ValueError):
    """Un mensaje de la extensión que no pasa la validación."""


def crypto_available() -> bool:
    """¿Puede yt-dlp descifrar HLS con AES-128 por sí mismo? Usa el mismo Python que este script."""
    return any(importlib.util.find_spec(name) is not None for name in ("Cryptodome", "Crypto"))


def explain_failure(last_error: str | None, code: int, needs_crypto: bool) -> str:
    """Mensaje para el usuario cuando yt-dlp termina mal."""
    if needs_crypto:
        return CRYPTO_HINT
    return (last_error or f"yt-dlp terminó con código {code}")[:600]


# --- Configuración ----------------------------------------------------------


def config_path() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "offloader" / "config.json"


def default_out_dir() -> Path:
    videos = None
    if shutil.which("xdg-user-dir"):
        try:
            found = subprocess.run(
                ["xdg-user-dir", "VIDEOS"], capture_output=True, text=True, timeout=5, check=False
            ).stdout.strip()
            # Sin carpeta de vídeos configurada devuelve el propio HOME.
            if found and Path(found) != Path.home():
                videos = Path(found)
        except (OSError, subprocess.SubprocessError):
            videos = None
    return (videos or Path.home() / "Videos") / "Offloader"


def load_config() -> dict:
    """Configuración local. La escribe install.sh; lo que falte se deduce."""
    data: dict = {}
    try:
        loaded = json.loads(config_path().read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except (OSError, ValueError):
        pass

    def tool(key: str, name: str) -> str | None:
        value = data.get(key)
        if isinstance(value, str) and os.path.isabs(value) and os.access(value, os.X_OK):
            return value
        return shutil.which(name)

    out_dir = data.get("outDir")
    return {
        "outDir": Path(out_dir).expanduser() if isinstance(out_dir, str) and out_dir else default_out_dir(),
        "ytDlp": tool("ytDlp", "yt-dlp"),
        "ffmpeg": tool("ffmpeg", "ffmpeg"),
        "bwrap": tool("bwrap", "bwrap"),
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
    """Nombre de archivo seguro, sin extensión ni separadores de ruta."""
    text = value if isinstance(value, str) else ""
    text = CONTROL_RE.sub(" ", text)
    text = re.sub(r'[/\\:*?"<>|]', " ", text)
    # yt-dlp interpreta % en la plantilla de salida.
    text = text.replace("%", " ")
    # Sin guion inicial: un nombre así se confunde con una opción en cualquier comando.
    text = re.sub(r"\s+", " ", text).strip(" .").lstrip("-").strip(" .")
    while len(text.encode("utf-8")) > MAX_NAME_BYTES:
        text = text[:-1]
    return text.strip(" .") or "video"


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


def build_command(config: dict, job: dict, cookie_file: str | None, stem: str) -> list[str]:
    """Línea de yt-dlp para un trabajo ya validado. Siempre lista, nunca cadena."""
    command = [
        config["ytDlp"],
        "--ignore-config",
        "--no-playlist",
        "--newline",
        "--progress",
        "--progress-template",
        PROGRESS_TEMPLATE,
        "--progress-template",
        POST_TEMPLATE,
        "--print",
        "after_move:" + FILE_PREFIX + "%(filepath)s",
        "-f",
        format_selector(job.get("maxHeight")),
        "--merge-output-format",
        "mp4",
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
    if len(parts) != 8:
        return None

    def number(text: str) -> float | None:
        try:
            return float(text)
        except ValueError:
            return None

    _status, downloaded, total, estimate, speed, eta, frag_index, frag_count = parts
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
    }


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
        except (BrokenPipeError, ValueError):
            pass  # El navegador ya cerró el puerto.


# --- Motor de JavaScript ------------------------------------------------------

JS_RUNTIMES = ("deno", "node", "bun", "qjs")


def find_js_runtime(sandboxed: bool) -> tuple[str, str] | None:
    """Motor de JavaScript que yt-dlp puede usar, como (nombre, ruta).

    YouTube lo necesita para ofrecer todas las calidades. Dentro del sandbox la
    carpeta personal no existe, así que uno instalado ahí (nvm, mise…) no vale.
    """
    home = str(Path.home()) + os.sep
    for name in JS_RUNTIMES:
        found = shutil.which(name)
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

    Se prefiere la carpeta de ejecución del usuario: es memoria (tmpfs), así que
    las cookies no llegan al disco, y solo él puede entrar.
    """
    override = os.environ.get("OFFLOADER_TMP")
    runtime = os.environ.get("XDG_RUNTIME_DIR")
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
    """¿La carpeta privada está en el tmpfs del usuario?"""
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime or os.environ.get("OFFLOADER_TMP"):
        return False
    try:
        return Path(runtime).resolve() in private_root().resolve().parents
    except OSError:
        return False


def process_alive(pid: int) -> bool:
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


def sandbox_command(bwrap: str, out_dir: Path, private_dir: str | None) -> list[str]:
    """Prefijo de bubblewrap para aislar a yt-dlp y ffmpeg.

    Dentro ven el sistema en solo lectura, no ven la carpeta personal ni la de
    ejecución (claves SSH, perfiles del navegador, sockets de sesión) y solo
    pueden escribir en la carpeta de destino. Si este ayudante muere, mueren.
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
    # Lo único escribible, montado encima de lo que se acaba de tapar.
    command += ["--bind", str(out_dir), str(out_dir)]
    if private_dir:
        command += ["--bind", private_dir, private_dir]
    command += ["--chdir", str(out_dir), "--"]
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
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(netscape_cookies(cookies))

            command = build_command(self.config, self.job, cookie_file, stem)
            if self.config.get("sandboxed"):
                command = sandbox_command(self.config["bwrap"], out_dir, private_dir) + command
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
                        start_new_session=True,  # grupo propio, para poder pararlo entero
                    )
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
                release_stem(out_dir, stem)
        send(result)

    def _follow(self, process: subprocess.Popen, out_dir: Path, stem: str) -> dict:
        """Sigue a yt-dlp mandando el progreso; devuelve el evento final sin enviarlo."""
        final_path = None
        last_error = None
        last_sent = 0.0
        stage = "downloading"
        needs_crypto = False
        assert process.stdout is not None
        for raw in process.stdout:
            line = raw.rstrip("\n")
            now = time.monotonic()
            if DELEGATION_MARK in line:
                needs_crypto = True
                if self.job.get("cookies"):
                    # yt-dlp le pasaría las cookies a ffmpeg por línea de comandos, a la
                    # vista de otros procesos. Se para aquí y se le explica al usuario.
                    terminate_group(process)
                    break
            elif line.startswith(PROGRESS_PREFIX):
                progress = parse_progress(line)
                if progress and now - last_sent >= PROGRESS_INTERVAL:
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
            if not final_path:
                found = sorted(out_dir.glob(glob_escape(stem) + ".*"))
                final_path = str(found[0]) if found else None
            if final_path and os.path.isfile(final_path):
                return {"type": "done", "id": self.id, "path": final_path, "size": os.path.getsize(final_path)}
            last_error = last_error or "yt-dlp terminó sin dejar ningún archivo"
        return {"type": "error", "id": self.id, "message": explain_failure(last_error, code, needs_crypto)}


def terminate_group(process: subprocess.Popen) -> None:
    """Para yt-dlp y lo que haya lanzado (ffmpeg). Primero por las buenas."""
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


class Host:
    def __init__(self) -> None:
        self.config = load_config()
        self.config["sandboxed"] = self.config["sandbox"] and sandbox_usable(self.config["bwrap"])
        self.config["jsRuntime"] = find_js_runtime(self.config["sandboxed"])
        self.downloads: dict[str, Download] = {}
        try:
            purge_stale(private_root())
        except OSError:
            pass  # Sin carpeta privada no hay restos que limpiar; la descarga lo dirá si falla.

    def tool_version(self) -> str | None:
        if not self.config["ytDlp"]:
            return None
        try:
            return subprocess.run(
                [self.config["ytDlp"], "--version"], capture_output=True, text=True, timeout=15, check=False
            ).stdout.strip() or None
        except (OSError, subprocess.SubprocessError):
            return None

    def handle(self, message: dict) -> None:
        kind = message.get("type")
        if kind == "ping":
            send(
                {
                    "type": "pong",
                    "version": VERSION,
                    "ytDlp": self.tool_version(),
                    "ffmpeg": bool(self.config["ffmpeg"]),
                    "crypto": crypto_available(),
                    "sandbox": bool(self.config["sandboxed"]),
                    "cookiesInMemory": cookies_in_memory(),
                    "jsRuntime": self.config["jsRuntime"][0] if self.config["jsRuntime"] else None,
                    "outDir": str(self.config["outDir"]),
                }
            )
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
        """Abre la carpeta de un archivo descargado, solo si está dentro del destino."""
        if not isinstance(path, str) or not shutil.which("xdg-open"):
            return
        try:
            target = Path(path).resolve()
            out_dir = self.config["outDir"].resolve()
        except OSError:
            return
        if target != out_dir and out_dir not in target.parents:
            return
        folder = target if target.is_dir() else target.parent
        subprocess.Popen(
            ["xdg-open", str(folder)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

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


def main() -> int:
    if not caller_allowed(sys.argv):
        return 2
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
