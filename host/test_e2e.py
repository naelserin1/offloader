"""Prueba de punta a punta del ayudante, sin navegador.

Instala el ayudante en una carpeta desechable, arranca su lanzador como lo haría
el navegador y descarga de verdad (yt-dlp + ffmpeg) de un servidor local con
vídeos sintéticos y documentos de prueba. También cambia la carpeta de destino,
con un diálogo de mentira. Es la prueba que corre en Linux, macOS y Windows.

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
PDF = b"%PDF-1.4\n" + b"apuntes de prueba " * 20000 + b"\n%%EOF\n"
PPTX = b"PK\x03\x04" + bytes(range(256)) * 600
# Un diálogo de carpetas de mentira: contesta lo que diga un archivo (la carpeta y, debajo,
# cuánto tarda), y si el archivo no está es que el usuario canceló.
FAKE_DIALOG = """#!/bin/sh
[ -f "$OFFLOADER_FAKE_ANSWER" ] || exit 1
delay=$(sed -n 2p "$OFFLOADER_FAKE_ANSWER")
[ -n "$delay" ] && sleep "$delay"
sed -n 1p "$OFFLOADER_FAKE_ANSWER"
"""
FAKE_DIALOG_WORKS = sys.platform.startswith("linux")


def ffmpeg(*args) -> None:
    subprocess.run([TOOLS["ffmpeg"], "-v", "error", "-y", *args], check=True, timeout=180)


def make_media(media: Path) -> None:
    """Un MP4, un HLS, un HLS cifrado con AES-128 y un DASH (vídeo y audio aparte), de pocos segundos."""
    source = [
        "-f", "lavfi", "-i", f"testsrc2=size=320x180:rate=25:duration={SECONDS}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={SECONDS}",
    ]  # fmt: skip
    codecs = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "aac"]
    for folder in ("hls", "aes", "dash", "privado", "lento", "multi", "docs"):
        (media / folder).mkdir(parents=True)

    (media / "docs" / "apuntes.pdf").write_bytes(PDF)
    (media / "docs" / "tema.pptx").write_bytes(PPTX)
    (media / "privado" / "tema.pptx").write_bytes(PPTX)
    # Lo que devuelve un sitio cuando la sesión caducó: una página, aunque la dirección acabe en .pdf.
    (media / "docs" / "caducado.pdf").write_bytes(b"<!doctype html><title>Inicia sesion</title>" + b" " * 4000)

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

    # Una película con dos pistas de audio. Se distinguen por su frecuencia de muestreo.
    hls = ["-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod"]
    multi = media / "multi"
    ffmpeg(*source[:4], "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "25", "-an",
           *hls, "-hls_segment_filename", str(multi / "v_%03d.ts"), str(multi / "video.m3u8"))  # fmt: skip
    for lang, rate in (("es", 44100), ("en", 48000)):
        ffmpeg("-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={rate}:duration={SECONDS}", "-c:a", "aac",
               *hls, "-hls_segment_filename", str(multi / f"{lang}_%03d.ts"), str(multi / f"audio_{lang}.m3u8"))  # fmt: skip
    (multi / "master.m3u8").write_text(
        "#EXTM3U\n#EXT-X-VERSION:3\n"
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Español",LANGUAGE="es",DEFAULT=YES,AUTOSELECT=YES,URI="audio_es.m3u8"\n'
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="audio_en.m3u8"\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2",AUDIO="aud"\n'
        "video.m3u8\n",
        encoding="utf-8",
    )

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
        [TOOLS["ffprobe"], "-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate:format=duration", "-of", "json", path],
        capture_output=True, text=True, check=True, timeout=60,
    ).stdout  # fmt: skip
    info = json.loads(out)
    kinds = [stream["codec_type"] for stream in info["streams"]]
    return {"video": "video" in kinds, "audio": "audio" in kinds, "subtitle": "subtitle" in kinds,
            "codecs": [stream["codec_name"] for stream in info["streams"]],
            "rates": [int(stream["sample_rate"]) for stream in info["streams"] if stream["codec_type"] == "audio"],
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
            # Nunca el diálogo de verdad: en una prueba no hay quien lo conteste.
            OFFLOADER_PICKER="zenity",
            OFFLOADER_FAKE_ANSWER=str(root / "respuesta-del-dialogo"),
        )
        cls.answer = root / "respuesta-del-dialogo"
        if FAKE_DIALOG_WORKS:
            fake = root / "bin"
            fake.mkdir()
            (fake / "zenity").write_text(FAKE_DIALOG, encoding="utf-8")
            (fake / "zenity").chmod(0o755)
            cls.env["PATH"] = str(fake) + os.pathsep + cls.env.get("PATH", "")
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
        self.assertEqual(pong["recentDirs"], [])
        self.assertGreater(pong["freeBytes"], 0)
        self.assertEqual(pong["picker"], FAKE_DIALOG_WORKS)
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

    # --- Documentos ---

    def test_15_un_pdf(self):
        before = len(self.helper.seen)
        done = self.download("/docs/apuntes.pdf", "Apuntes del tema 1: redes", document={"format": "pdf"})
        self.assertEqual(done["type"], "done", done)
        saved = Path(done["path"])
        self.assertEqual((saved.parent, saved.name), (self.out, "Apuntes del tema 1 redes.pdf"))
        self.assertEqual(saved.read_bytes(), PDF)
        self.assertEqual(done["size"], len(PDF))
        progress = [e for e in self.helper.seen[before:] if e["type"] == "progress" and e.get("percent") is not None]
        self.assertTrue(progress, "un documento también dice cuánto lleva")

    def test_16_una_presentacion_tras_iniciar_sesion(self):
        refused = self.download("/privado/tema.pptx", "Tema sin sesión", document={"format": "pptx"})
        self.assertEqual(refused["type"], "error", refused)
        self.assertIn("iniciar sesión", refused["message"])
        self.assertEqual(list(self.out.glob("Tema sin sesión*")), [])

        name, value = SESSION_COOKIE.split("=")
        cookie = {"name": name, "value": value, "domain": "127.0.0.1", "path": "/", "secure": False,
                  "httpOnly": True, "hostOnly": True}  # fmt: skip
        done = self.download("/privado/tema.pptx", "Tema 2", document={"format": "pptx"}, cookies=[cookie])
        self.assertEqual(done["type"], "done", done)
        self.assertEqual(Path(done["path"]).name, "Tema 2.pptx")
        self.assertEqual(Path(done["path"]).read_bytes(), PPTX)
        leftovers = list((self.private / "offloader").iterdir()) if (self.private / "offloader").exists() else []
        self.assertEqual(leftovers, [], "las cookies se borran antes de avisar")

    def test_17_una_pagina_web_no_se_guarda_como_documento(self):
        refused = self.download("/docs/caducado.pdf", "Caducado", document={"format": "pdf"})
        self.assertEqual((refused["type"], refused.get("message")), ("error", host.HTML_INSTEAD))
        # Ni un tipo que no sea de documento, ni un PDF que resulta ser otra cosa.
        self.assertEqual(self.download("/docs/apuntes.pdf", "Programa", document={"format": "exe"})["type"], "error")
        wrong = self.download("/docs/tema.pptx", "Disfrazado", document={"format": "pdf"})
        self.assertEqual(wrong["type"], "error", wrong)
        self.assertIn("no es un archivo PDF", wrong["message"])
        for name in ("Caducado", "Programa", "Disfrazado"):
            self.assertEqual(list(self.out.glob(f"{name}*")), [], name)

    # --- Carpeta de destino ---

    def folder(self, kind: str, timeout=60, **extra) -> dict:
        type(self).counter += 1
        request = f"carpeta-{self.counter}"
        self.helper.send({"type": kind, "id": request, **extra})
        return self.helper.wait(lambda e: e["type"] == "folder" and e.get("id") == request, timeout=timeout)

    def test_18_cambiar_de_carpeta_y_volver(self):
        cinema = self.home / "Cine de prueba ñ"
        reply = self.folder("set-folder", path=str(cinema))
        self.assertEqual((reply["ok"], Path(reply["outDir"]), [Path(p) for p in reply["recentDirs"]]), (True, cinema, [self.out]))
        self.assertGreater(reply["freeBytes"], 0)
        try:
            done = self.download("/clip.mp4", "Película")
            self.assertEqual(done["type"], "done", done)
            self.assertEqual(Path(done["path"]), cinema / "Película.mp4")
            self.assertTrue(probe(done["path"])["video"])
            self.assertEqual([p.name for p in cinema.iterdir()], ["Película.mp4"], "ni carpetas de trabajo ni restos")

            # Queda apuntado para la próxima vez, sin perder el resto de la configuración.
            with mock.patch.dict(os.environ, self.env, clear=True):
                saved = json.loads(host.config_path().read_text(encoding="utf-8"))
            self.assertEqual(Path(saved["outDir"]), cinema)
            self.assertEqual(saved["ytDlp"], TOOLS["yt-dlp"])
            self.helper.send({"type": "ping"})
            self.assertEqual(Path(self.helper.wait(lambda e: e["type"] == "pong")["outDir"]), cinema)

            # Una carpeta que no vale se dice y no cambia nada.
            for bad in (str(self.home / ".config" / "autostart"), "relativa/sin/raiz", ""):
                refused = self.folder("set-folder", path=bad)
                self.assertEqual((refused["ok"], Path(refused["outDir"])), (False, cinema), bad)
                self.assertTrue(refused["error"])
            self.assertFalse((self.home / ".config" / "autostart").exists())
        finally:
            back = self.folder("set-folder", path=str(self.out))
        self.assertEqual((back["ok"], Path(back["outDir"]), [Path(p) for p in back["recentDirs"]]), (True, self.out, [cinema]))
        self.assert_saved(self.download("/clip.mp4", "De vuelta"), "De vuelta.mp4")

    def test_19_elegir_carpeta_con_el_dialogo_del_sistema(self):
        if not FAKE_DIALOG_WORKS:
            # Aquí el diálogo de verdad no se puede abrir en una prueba: se comprueba que, sin
            # forma de abrirlo, se dice y se sigue pudiendo escribir la ruta.
            reply = self.folder("pick-folder")
            self.assertEqual((reply["ok"], reply.get("error"), Path(reply["outDir"])), (False, host.NO_PICKER_HINT, self.out))
            return
        chosen = self.home / "Elegida en el diálogo"
        chosen.mkdir()
        before = len(self.helper.seen)
        self.answer.write_text(f"{chosen}\n{host.HEARTBEAT_INTERVAL + 1}\n", encoding="utf-8")
        try:
            reply = self.folder("pick-folder")
            self.assertEqual((reply["ok"], Path(reply["outDir"])), (True, chosen))
            waiting = [e for e in self.helper.seen[before:] if e["type"] == "waiting"]
            self.assertTrue(waiting, "con el diálogo abierto el ayudante avisa de que sigue esperando")

            # Cancelar el diálogo no cambia nada.
            self.answer.unlink()
            reply = self.folder("pick-folder")
            self.assertEqual((reply["ok"], reply.get("cancelled"), Path(reply["outDir"])), (False, True, chosen))

            # Lo elegido en el diálogo pasa por la misma validación que una ruta escrita.
            self.answer.write_text(f"{self.home / '.ssh'}\n", encoding="utf-8")
            reply = self.folder("pick-folder")
            self.assertEqual((reply["ok"], Path(reply["outDir"])), (False, chosen))
            self.assertIn("oculta", reply["error"])
        finally:
            self.answer.unlink(missing_ok=True)
            self.folder("set-folder", path=str(self.out))

    # --- Películas: idioma del audio y varias descargas ---

    def test_20_la_pista_de_audio_en_el_idioma_pedido(self):
        for lang, rate in (("en", 48000), ("es", 44100)):
            info = self.assert_saved(self.download("/multi/master.m3u8", f"Película en {lang}", audioLangs=[lang]), f"Película en {lang}.mp4")
            self.assertTrue(info["video"])
            self.assertEqual(info["rates"], [rate], lang)
        # Un idioma que la película no trae no la deja sin audio.
        info = self.assert_saved(self.download("/multi/master.m3u8", "Película en francés", audioLangs=["fr"]), "Película en francés.mp4")
        self.assertEqual((info["video"], len(info["rates"])), (True, 1))
        # Y en solo audio también se respeta.
        info = self.assert_saved(
            self.download("/multi/master.m3u8", "Banda sonora", mode="audio", audioFormat="m4a", audioLangs=["en"]), "Banda sonora.m4a"
        )
        self.assertEqual((info["video"], info["rates"]), (False, [48000]))

    def slow(self, job_id: str, **extra) -> None:
        self.helper.send({"type": "download", "id": job_id, "url": self.site + "/lento/clip.mp4", "name": f"Cola {job_id}",
                          "headers": {}, "cookies": [], **extra})  # fmt: skip

    def test_21_la_cuarta_descarga_espera_su_turno_si_se_pide_cola(self):
        started = lambda job: lambda e: e.get("id") == job and e["type"] == "progress" and e["stage"] == "downloading"  # noqa: E731
        jobs = [f"cola-{n}" for n in range(1, 6)]
        try:
            for job in jobs[:3]:
                self.slow(job, queue=True)
            for job in jobs[:3]:
                self.helper.wait(started(job))
            before = len(self.helper.seen)

            # Sin pedir cola, la cuarta se rechaza como hacía la versión anterior.
            self.slow("sin-cola")
            refused = self.helper.finished("sin-cola")
            self.assertEqual(refused["type"], "error")
            self.assertIn("3 descargas en marcha", refused["message"])

            # Con cola, espera. Y se le dice.
            self.slow(jobs[3], queue=True)
            self.slow(jobs[4], queue=True)
            for job in jobs[3:]:
                self.helper.wait(lambda e, job=job: e.get("id") == job and e["type"] == "progress" and e["stage"] == "queued")
            self.assertFalse(any(started(job)(e) for job in jobs[3:] for e in self.helper.seen[before:]))

            # Al quedar un hueco entra la que llevaba más tiempo esperando.
            self.helper.send({"type": "cancel", "id": jobs[0]})
            self.assertEqual(self.helper.finished(jobs[0])["type"], "cancelled")
            self.helper.wait(started(jobs[3]))
            self.assertFalse(any(started(jobs[4])(e) for e in self.helper.seen[before:]), "la quinta sigue esperando")

            # Una que espera también se puede cancelar.
            self.helper.send({"type": "cancel", "id": jobs[4]})
            self.assertEqual(self.helper.finished(jobs[4])["type"], "cancelled")
        finally:
            for job in jobs:
                self.helper.send({"type": "cancel", "id": job})
        # Las tres cancelaciones llegan en cualquier orden: se esperan juntas, no una tras otra,
        # porque `wait` descarta lo que no busca y una que llegara antes de tiempo se perdería.
        pending = set(jobs[1:4])
        ends = {}
        while pending:
            event = self.helper.wait(lambda e: e.get("id") in pending and e["type"] in ("done", "error", "cancelled"))
            ends[event["id"]] = event["type"]
            pending.discard(event["id"])
        self.assertEqual(ends, {job: "cancelled" for job in jobs[1:4]})
        self.assertEqual([path.name for path in self.out.glob("Cola*")], [])

    def test_99_no_queda_ninguna_carpeta_de_trabajo(self):
        hidden = [path.name for path in self.out.iterdir() if path.name.startswith(".")]
        self.assertEqual(hidden, [])


if __name__ == "__main__":
    unittest.main()
