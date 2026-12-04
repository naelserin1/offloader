"""Prueba de punta a punta del ayudante, sin navegador.

Instala el ayudante en una carpeta desechable, arranca su lanzador como lo haría
el navegador y descarga de verdad (yt-dlp + ffmpeg) de un servidor local con
vídeos sintéticos. Es la prueba que corre en Linux, macOS y Windows.

    python -m unittest host/test_e2e.py

Se salta entera si faltan yt-dlp, ffmpeg o ffprobe.
"""

import functools
import http.server
import json
import os
import queue
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import install as installer  # noqa: E402
import offloader_host as host  # noqa: E402

CALLER = "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/"
SESSION_COOKIE = "sesion=prueba-e2e"
TOOLS = {name: host.which(name) for name in ("yt-dlp", "ffmpeg", "ffprobe")}
MISSING = [name for name, path in TOOLS.items() if not path]
# En la integración continua esta prueba no se puede saltar en silencio: si
# falta una herramienta es que el entorno está mal montado, y tiene que fallar.
REQUIRED = os.environ.get("OFFLOADER_REQUIRE_E2E") == "1"
SECONDS = 3


def ffmpeg(*args) -> None:
    subprocess.run([TOOLS["ffmpeg"], "-v", "error", "-y", *args], check=True, timeout=180)


def make_media(media: Path) -> None:
    """Un MP4, un HLS, un HLS cifrado con AES-128 y un DASH (vídeo y audio aparte), de pocos segundos."""
    source = [
        "-f", "lavfi", "-i", f"testsrc2=size=320x180:rate=25:duration={SECONDS}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={SECONDS}",
    ]  # fmt: skip
    codecs = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "aac"]
    for folder in ("hls", "aes", "dash", "privado", "lento"):
        (media / folder).mkdir(parents=True)

    ffmpeg(*source, *codecs, "-movflags", "+faststart", str(media / "clip.mp4"))
    shutil.copyfile(media / "clip.mp4", media / "privado" / "clip.mp4")
    shutil.copyfile(media / "clip.mp4", media / "lento" / "clip.mp4")

    ffmpeg(*source, *codecs, "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod",
           "-hls_segment_filename", str(media / "hls" / "seg_%03d.ts"), str(media / "hls" / "index.m3u8"))  # fmt: skip

    key = media / "aes" / "key.bin"
    key.write_bytes(os.urandom(16))
    info = media / "aes" / "key.info"
    info.write_text(f"key.bin\n{key}\n", encoding="utf-8")
    ffmpeg(*source, *codecs, "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod",
           "-hls_key_info_file", str(info),
           "-hls_segment_filename", str(media / "aes" / "seg_%03d.ts"), str(media / "aes" / "index.m3u8"))  # fmt: skip
    info.unlink()

    # ffmpeg escribe los trozos del DASH junto al manifiesto, con rutas relativas a la carpeta de trabajo.
    subprocess.run(
        [TOOLS["ffmpeg"], "-v", "error", "-y", *source, *codecs, "-f", "dash", "-seg_duration", "1",
         "-use_template", "1", "-use_timeline", "1", "manifest.mpd"],  # fmt: skip
        check=True,
        timeout=180,
        cwd=media / "dash",
    )


class Handler(http.server.SimpleHTTPRequestHandler):
    """Sirve los vídeos. /privado/ exige la cookie de sesión y /lento/ va despacio, para poder cancelar."""

    seen: list = []

    def log_message(self, *_args):  # silencio
        pass

    def do_GET(self):
        Handler.seen.append((self.path, self.headers.get("Cookie") or ""))
        if self.path.startswith("/privado/") and SESSION_COOKIE not in (self.headers.get("Cookie") or ""):
            self.send_error(403)
            return
        if self.path.startswith("/lento/"):
            data = Path(self.translate_path(self.path)).read_bytes() * 40
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            try:
                for start in range(0, len(data), 16384):
                    self.wfile.write(data[start : start + 16384])
                    time.sleep(0.05)
            except OSError:
                pass  # quien descargaba se fue: es lo que se quería
            return
        super().do_GET()


class Helper:
    """El ayudante en marcha, hablándole por stdin y stdout como hace el navegador."""

    def __init__(self, launcher: Path, env: dict):
        self.process = subprocess.Popen([str(launcher), CALLER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.events: "queue.Queue[dict]" = queue.Queue()
        self.seen: list = []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        stream = self.process.stdout
        while True:
            header = stream.read(4)
            if len(header) < 4:
                return
            (length,) = struct.unpack("=I", header)
            self.events.put(json.loads(stream.read(length)))

    def send(self, message: dict) -> None:
        body = json.dumps(message).encode()
        self.process.stdin.write(struct.pack("=I", len(body)) + body)
        self.process.stdin.flush()

    def wait(self, accept, timeout=180) -> dict:
        """Espera un evento que cumpla `accept`. Los que pasan mientras tanto quedan en `seen`."""
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise AssertionError(f"el ayudante no respondió a tiempo; visto: {self.seen[-5:]}")
            try:
                event = self.events.get(timeout=left)
            except queue.Empty:
                continue
            self.seen.append(event)
            if accept(event):
                return event

    def finished(self, job_id: str) -> dict:
        return self.wait(lambda e: e.get("id") == job_id and e["type"] in ("done", "error", "cancelled"))

    def close(self) -> int:
        try:
            self.process.stdin.close()
        except OSError:
            pass
        return self.process.wait(timeout=30)


def probe(path: str) -> dict:
    out = subprocess.run(
        [TOOLS["ffprobe"], "-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json", path],
        capture_output=True, text=True, check=True, timeout=60,
    ).stdout  # fmt: skip
    info = json.loads(out)
    kinds = [stream["codec_type"] for stream in info["streams"]]
    return {"video": "video" in kinds, "audio": "audio" in kinds, "subtitle": "subtitle" in kinds,
            "codecs": [stream["codec_name"] for stream in info["streams"]],
            "duration": float(info["format"]["duration"])}  # fmt: skip


@unittest.skipIf(MISSING and not REQUIRED, f"faltan herramientas: {MISSING}")
class EndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if MISSING:
            raise AssertionError(f"OFFLOADER_REQUIRE_E2E=1 y faltan herramientas: {MISSING}")
        cls._tmp = tempfile.TemporaryDirectory()
        root = Path(cls._tmp.name).resolve()
        cls.media, cls.home, cls.out = root / "media", root / "casa", root / "casa" / "Vídeos de prueba"
        cls.private = root / "privado"
        make_media(cls.media)

        handler = functools.partial(Handler, directory=str(cls.media))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.site = f"http://127.0.0.1:{cls.server.server_address[1]}"

        cls.env = dict(os.environ)
        cls.env.update(
            HOME=str(cls.home),
            USERPROFILE=str(cls.home),
            XDG_CONFIG_HOME=str(cls.home / ".config"),
            XDG_DATA_HOME=str(cls.home / ".local" / "share"),
            APPDATA=str(cls.home / "AppData" / "Roaming"),
            LOCALAPPDATA=str(cls.home / "AppData" / "Local"),
            OFFLOADER_TMP=str(cls.private),
        )
        cls.private.mkdir(parents=True)
        # La configuración se escribe antes de instalar: el instalador la respeta.
        with mock.patch.dict(os.environ, cls.env, clear=True):
            config = host.config_path()
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({"outDir": str(cls.out), **{k: TOOLS[n] for k, n in (("ytDlp", "yt-dlp"), ("ffmpeg", "ffmpeg"))}}), encoding="utf-8")

        # Con tilde a propósito: en Windows el lanzador es un .bat y cmd no los lee en UTF-8.
        dest = root / "aplicación"
        installed = subprocess.run(
            [sys.executable, str(HERE / "install.py"), "--dest", str(dest),
             "--firefox-dir", str(root / "ff"), "--chromium-dir", str(root / "cr")],  # fmt: skip
            env=cls.env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180, check=False,
        )  # fmt: skip
        if installed.returncode != 0:
            raise AssertionError("no se pudo instalar: " + installed.stdout + installed.stderr)
        cls.launcher = dest / installer.launcher_name()
        cls.helper = Helper(cls.launcher, cls.env)
        cls.helper.send({"type": "ping"})
        cls.pong = cls.helper.wait(lambda e: e["type"] == "pong")
        cls.counter = 0

    @classmethod
    def tearDownClass(cls):
        try:
            cls.helper.close()
        finally:
            cls.server.shutdown()
            cls.server.server_close()
            cls._tmp.cleanup()

    def download(self, path: str, name: str, **extra) -> dict:
        type(self).counter += 1
        job_id = f"e2e-{self.counter}"
        self.helper.send({"type": "download", "id": job_id, "url": self.site + path, "name": name,
                          "headers": {}, "cookies": [], **extra})  # fmt: skip
        return self.helper.finished(job_id)

    def assert_saved(self, event: dict, file_name: str) -> dict:
        self.assertEqual(event["type"], "done", event)
        saved = Path(event["path"])
        self.assertEqual(saved.name, file_name)
        self.assertEqual(saved.parent, self.out)
        self.assertTrue(saved.is_file())
        self.assertEqual(event["size"], saved.stat().st_size)
        return probe(str(saved))

    # ---------------------------------------------------------------------

    def test_01_el_ayudante_dice_como_esta(self):
        pong = self.pong
        self.assertEqual(pong["version"], host.VERSION)
        self.assertEqual(pong["platform"], host.platform_name())
        self.assertEqual(pong["features"], list(host.FEATURES))
        self.assertTrue(pong["ffmpeg"])
        self.assertRegex(pong["ytDlp"] or "", r"^\d{4}\.\d+\.\d+")
        self.assertEqual(Path(pong["outDir"]), self.out)
        self.assertIsInstance(pong["crypto"], bool)
        if host.platform_name() != "linux":
            self.assertFalse(pong["sandbox"])
            self.assertFalse(pong["cookiesInMemory"])

    def test_02_archivo_directo_con_un_nombre_dificil(self):
        info = self.assert_saved(self.download("/clip.mp4", "Introducción ñ: clase/1 ¿sí?"), "Introducción ñ clase 1 ¿sí.mp4")
        self.assertTrue(info["video"] and info["audio"])
        self.assertAlmostEqual(info["duration"], SECONDS, delta=0.6)

    def test_03_el_mismo_nombre_no_pisa_el_anterior(self):
        self.assert_saved(self.download("/clip.mp4", "Repetida"), "Repetida.mp4")
        self.assert_saved(self.download("/clip.mp4", "Repetida"), "Repetida (2).mp4")

    def test_04_hls(self):
        info = self.assert_saved(self.download("/hls/index.m3u8", "Clase HLS"), "Clase HLS.mp4")
        self.assertTrue(info["video"] and info["audio"])
        self.assertAlmostEqual(info["duration"], SECONDS, delta=0.6)

    def test_05_hls_cifrado_con_aes_128(self):
        if not self.pong["crypto"]:
            self.skipTest("este yt-dlp no tiene pycryptodomex")
        info = self.assert_saved(self.download("/aes/index.m3u8", "Clase cifrada"), "Clase cifrada.mp4")
        self.assertTrue(info["video"] and info["audio"])

    def test_06_dash_en_dos_partes_con_un_solo_recorrido_de_progreso(self):
        before = len(self.helper.seen)
        info = self.assert_saved(self.download("/dash/manifest.mpd", "Clase DASH"), "Clase DASH.mp4")
        self.assertTrue(info["video"] and info["audio"])
        percents = [e["percent"] for e in self.helper.seen[before:]
                    if e["type"] == "progress" and e["stage"] == "downloading" and e.get("percent") is not None]  # fmt: skip
        self.assertEqual(percents, sorted(percents), "el porcentaje no retrocede al pasar del vídeo al audio")

    def test_07_solo_audio_en_mp3(self):
        info = self.assert_saved(self.download("/hls/index.m3u8", "Solo audio", mode="audio", audioFormat="mp3"), "Solo audio.mp3")
        self.assertEqual((info["video"], info["audio"]), (False, True))
        self.assertEqual(info["codecs"], ["mp3"])

    def test_08_solo_audio_en_m4a_desde_dash(self):
        info = self.assert_saved(self.download("/dash/manifest.mpd", "Audio m4a", mode="audio", audioFormat="m4a"), "Audio m4a.m4a")
        self.assertEqual((info["video"], info["audio"]), (False, True))

    def test_09_contenedor_mkv(self):
        info = self.assert_saved(self.download("/hls/index.m3u8", "En MKV", container="mkv"), "En MKV.mkv")
        self.assertTrue(info["video"] and info["audio"])

    def test_10_pedir_subtitulos_donde_no_los_hay_no_rompe_la_descarga(self):
        info = self.assert_saved(self.download("/clip.mp4", "Sin subtítulos", subtitles=["es", "en"]), "Sin subtítulos.mp4")
        self.assertTrue(info["video"] and info["audio"])

    def test_11_con_la_cookie_de_sesion_y_sin_dejar_rastro(self):
        refused = self.download("/privado/clip.mp4", "Privada sin sesión")
        self.assertEqual(refused["type"], "error", refused)
        self.assertIn("403", refused["message"])
        self.assertEqual(list(self.out.glob("Privada sin sesión*")), [])

        name, value = SESSION_COOKIE.split("=")
        cookie = {"name": name, "value": value, "domain": "127.0.0.1", "path": "/", "secure": False,
                  "httpOnly": True, "hostOnly": True}  # fmt: skip
        self.assert_saved(self.download("/privado/clip.mp4", "Privada", cookies=[cookie]), "Privada.mp4")
        self.assertTrue(any(path == "/privado/clip.mp4" and SESSION_COOKIE in sent for path, sent in Handler.seen))
        # Cuando el ayudante avisa de que terminó, el archivo de cookies ya no existe.
        leftovers = list((self.private / "offloader").iterdir()) if (self.private / "offloader").exists() else []
        self.assertEqual(leftovers, [])

    def test_12_cancelar_a_medias_no_deja_restos(self):
        type(self).counter += 1
        job_id = f"e2e-{self.counter}"
        self.helper.send({"type": "download", "id": job_id, "url": self.site + "/lento/clip.mp4", "name": "Lenta",
                          "headers": {}, "cookies": []})  # fmt: skip
        self.helper.wait(lambda e: e.get("id") == job_id and e["type"] == "progress" and e["stage"] == "downloading")
        self.helper.send({"type": "cancel", "id": job_id})
        self.assertEqual(self.helper.finished(job_id)["type"], "cancelled")
        self.assertEqual([path.name for path in self.out.glob("Lenta*")], [])

    def test_13_lo_que_no_es_una_url_http_se_rechaza(self):
        for index, url in enumerate(("file:///etc/passwd", "--exec=calc", "ftp://127.0.0.1/x")):
            job_id = f"malo-{index}"
            self.helper.send({"type": "download", "id": job_id, "url": url, "name": "x", "headers": {}, "cookies": []})
            self.assertEqual(self.helper.finished(job_id)["type"], "error", url)
        self.assertEqual(list(self.out.glob("x.*")), [])

    def test_14_ensenar_un_archivo_de_fuera_no_hace_nada_y_el_ayudante_sigue(self):
        self.helper.send({"type": "reveal", "path": str(self.home / "no-esta-en-el-destino.txt")})
        self.helper.send({"type": "ping"})
        self.assertEqual(self.helper.wait(lambda e: e["type"] == "pong")["version"], host.VERSION)


if __name__ == "__main__":
    unittest.main()
