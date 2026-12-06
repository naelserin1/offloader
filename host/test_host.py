"""Pruebas del ayudante. Uso: python -m unittest host/test_host.py"""

import functools
import http.server
import io
import json
import os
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

sys.path.insert(0, str(Path(__file__).parent))

import offloader_host as host  # noqa: E402


def frame(payload) -> bytes:
    body = json.dumps(payload).encode()
    return struct.pack("=I", len(body)) + body


CONFIG = {"ytDlp": "/usr/bin/yt-dlp", "ffmpeg": "/usr/bin/ffmpeg", "outDir": Path("/destino"), "recentDirs": []}
POSIX = os.name != "nt"


def as_platform(name):
    """Hace que el ayudante se crea en otro sistema, para probar sus rutas desde cualquiera."""
    return mock.patch.multiple(host, IS_WINDOWS=name == "win", IS_MAC=name == "mac")


class Framing(unittest.TestCase):
    def test_lee_mensajes_seguidos_y_el_cierre(self):
        stream = io.BytesIO(frame({"type": "ping"}) + frame({"type": "cancel", "id": "a"}))
        self.assertEqual(host.read_message(stream), {"type": "ping"})
        self.assertEqual(host.read_message(stream), {"type": "cancel", "id": "a"})
        self.assertIsNone(host.read_message(stream))

    def test_mensaje_cortado_cuenta_como_cierre(self):
        self.assertIsNone(host.read_message(io.BytesIO(frame({"type": "ping"})[:-3])))
        self.assertIsNone(host.read_message(io.BytesIO(b"\x01\x00")))

    def test_rechaza_tamanos_absurdos_y_lo_que_no_es_objeto(self):
        with self.assertRaises(host.Invalid):
            host.read_message(io.BytesIO(struct.pack("=I", host.MAX_MESSAGE_BYTES + 1)))
        with self.assertRaises(host.Invalid):
            host.read_message(io.BytesIO(frame(["no", "soy", "objeto"])))

    def test_codifica_con_longitud_en_bytes(self):
        encoded = host.encode_message({"n": "ñ"})
        (length,) = struct.unpack("=I", encoded[:4])
        self.assertEqual(length, len(encoded) - 4)
        self.assertEqual(json.loads(encoded[4:]), {"n": "ñ"})


class Validation(unittest.TestCase):
    def test_solo_urls_http(self):
        self.assertEqual(host.validate_url("https://a.test/x?y=1"), "https://a.test/x?y=1")
        for bad in ("file:///etc/passwd", "ftp://a.test/x", "javascript:alert(1)", "", None, 42,
                    "https://a.test/x y", "https://a.test/\nx", "--exec=rm", "x" * 9000):
            with self.assertRaises(host.Invalid, msg=repr(bad)):
                host.validate_url(bad)

    def test_nombre_de_archivo_seguro(self):
        self.assertEqual(host.sanitize_name("Clase 1: Introducción"), "Clase 1 Introducción")
        self.assertEqual(host.sanitize_name("../../etc/passwd"), "etc passwd")
        self.assertEqual(host.sanitize_name("..hidden.."), "hidden")
        self.assertEqual(host.sanitize_name("100% real %(title)s"), "100 real (title)s")
        self.assertEqual(host.sanitize_name("a\x00b\nc"), "a b c")
        self.assertEqual(host.sanitize_name("   "), "video")
        self.assertEqual(host.sanitize_name(None), "video")
        self.assertLessEqual(len(host.sanitize_name("ñ" * 500).encode()), host.MAX_NAME_BYTES)

    def test_no_pisa_archivos_existentes(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.assertEqual(host.unique_stem(out, "Clase [1]"), "Clase [1]")
            (out / "Clase [1].mp4").touch()
            self.assertEqual(host.unique_stem(out, "Clase [1]"), "Clase [1] (2)")
            (out / "Clase [1] (2).mp4.part").touch()
            self.assertEqual(host.unique_stem(out, "Clase [1]"), "Clase [1] (3)")

    def test_dos_descargas_a_la_vez_no_eligen_el_mismo_nombre(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            first = host.reserve_stem(out, "Clase")
            second = host.reserve_stem(out, "Clase")
            self.assertEqual((first, second), ("Clase", "Clase (2)"))
            host.release_stem(out, first)
            # Liberado y sin archivo en disco, el nombre vuelve a estar libre.
            self.assertEqual(host.reserve_stem(out, "Clase"), "Clase")
            host.release_stem(out, "Clase")
            host.release_stem(out, second)

    def test_nombres_reservados_de_windows(self):
        self.assertEqual(host.sanitize_name("CON"), "_CON")
        self.assertEqual(host.sanitize_name("nul.tema 1"), "_nul.tema 1")
        self.assertEqual(host.sanitize_name("com1"), "_com1")
        self.assertEqual(host.sanitize_name("Consejo"), "Consejo")
        self.assertEqual(host.sanitize_name("COM10"), "COM10")

    def test_un_nombre_no_puede_empezar_por_guion(self):
        self.assertEqual(host.sanitize_name("--exec rm -rf"), "exec rm -rf")
        self.assertEqual(host.sanitize_name("- Intro"), "Intro")
        self.assertEqual(host.sanitize_name("---"), "video")

    def test_el_que_llama_tiene_que_ser_offloader(self):
        self.assertTrue(host.caller_allowed(["host.py"]))
        self.assertTrue(host.caller_allowed(["host.py", "/ruta/manifest.json", "offloader@offloader.local"]))
        self.assertTrue(host.caller_allowed(["host.py", "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/"]))
        self.assertFalse(host.caller_allowed(["host.py", "/ruta/manifest.json", "otra@extension"]))
        self.assertFalse(host.caller_allowed(["host.py", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]))


class Cookies(unittest.TestCase):
    def test_formato_netscape(self):
        text = host.netscape_cookies([
            {"name": "session", "value": "abc", "domain": "academia.test", "path": "/", "secure": True,
             "httpOnly": True, "hostOnly": True, "expirationDate": 1900000000.5},
            {"name": "pref", "value": "es", "domain": ".academia.test", "path": "/curso"},
            {"name": "sub", "value": "1", "domain": "cdn.test"},
        ])
        lines = text.splitlines()
        self.assertEqual(lines[0], "# Netscape HTTP Cookie File")
        self.assertEqual(lines[1], "#HttpOnly_academia.test\tFALSE\t/\tTRUE\t1900000000\tsession\tabc")
        self.assertEqual(lines[2], ".academia.test\tTRUE\t/curso\tFALSE\t0\tpref\tes")
        self.assertEqual(lines[3], ".cdn.test\tTRUE\t/\tFALSE\t0\tsub\t1")

    def test_descarta_cookies_que_romperian_el_archivo(self):
        text = host.netscape_cookies([
            {"name": "a\tb", "value": "1", "domain": "x.test"},
            {"name": "a", "value": "1\n.evil.test\tTRUE\t/\tFALSE\t0\tx\ty", "domain": "x.test"},
            {"name": "", "value": "1", "domain": "x.test"},
            {"name": "a", "value": 5, "domain": "x.test"},
            "no soy una cookie",
        ])
        self.assertEqual(text, "# Netscape HTTP Cookie File\n")
        self.assertEqual(host.netscape_cookies("nada"), "# Netscape HTTP Cookie File\n")


class Command(unittest.TestCase):
    def job(self, **extra):
        return {"id": "j1", "url": "https://a.test/manifest", **extra}

    def test_la_url_va_al_final_tras_el_separador(self):
        command = host.build_command(CONFIG, self.job(), None, "Clase 1")
        self.assertEqual(command[0], "/usr/bin/yt-dlp")
        self.assertEqual(command[-2:], ["--", "https://a.test/manifest"])
        self.assertIn("--ignore-config", command)
        self.assertEqual(command[command.index("--paths") + 1], str(CONFIG["outDir"]))
        self.assertEqual(command[command.index("--output") + 1], "Clase 1.%(ext)s")
        self.assertNotIn("--cookies", command)
        # En una descarga de verdad yt-dlp escribe en su carpeta de trabajo, no en la de destino.
        work = Path("/destino/.offloader-1-abc")
        staged = host.build_command(CONFIG, self.job(), None, "Clase 1", work)
        self.assertEqual(staged[staged.index("--paths") + 1], str(work))

    def test_cabeceras_solo_las_permitidas(self):
        command = host.build_command(
            CONFIG,
            self.job(headers={
                "referer": "https://academia.test/clase/1",
                "origin": "https://academia.test",
                "userAgent": "Mozilla/5.0 Firefox/161.0",
                "cookie": "session=robada",
                "x-raro": "1",
            }),
            "/tmp/c.txt",
            "v",
        )
        added = [command[i + 1] for i, a in enumerate(command) if a == "--add-header"]
        self.assertEqual(added, ["Referer:https://academia.test/clase/1", "Origin:https://academia.test"])
        self.assertEqual(command[command.index("--user-agent") + 1], "Mozilla/5.0 Firefox/161.0")
        self.assertEqual(command[command.index("--cookies") + 1], "/tmp/c.txt")
        self.assertFalse(any("robada" in part for part in command))

    def test_cabeceras_con_saltos_de_linea_se_descartan(self):
        command = host.build_command(
            CONFIG, self.job(headers={"referer": "https://a.test/\r\nX-Inyectada: 1"}), None, "v"
        )
        self.assertNotIn("--add-header", command)

    def test_motor_de_javascript(self):
        selector = lambda runtime: host.build_command({**CONFIG, "jsRuntime": runtime}, self.job(), None, "v")  # noqa: E731
        # deno lo activa yt-dlp por su cuenta; los demás hay que indicarlos con su ruta.
        self.assertNotIn("--js-runtimes", selector(("deno", "/usr/bin/deno")))
        self.assertNotIn("--js-runtimes", selector(None))
        command = selector(("node", "/usr/bin/node"))
        self.assertEqual(command[command.index("--js-runtimes") + 1], "node:/usr/bin/node")
        self.assertEqual(command[-2], "--", "las opciones van antes del separador")

    def test_solo_audio(self):
        command = host.build_command(CONFIG, self.job(mode="audio", audioFormat="m4a", maxHeight=1080), None, "v")
        self.assertEqual(command[command.index("-f") + 1], host.AUDIO_SELECTOR)
        self.assertIn("--extract-audio", command)
        self.assertEqual(command[command.index("--audio-format") + 1], "m4a")
        self.assertNotIn("--merge-output-format", command)
        self.assertEqual(command[-2:], ["--", "https://a.test/manifest"])
        # Un formato que no está en la lista no llega a yt-dlp.
        for bad in (None, "flac; rm -rf", ["mp3"], 3, "MP3"):
            fallback = host.build_command(CONFIG, self.job(mode="audio", audioFormat=bad), None, "v")
            self.assertEqual(fallback[fallback.index("--audio-format") + 1], "mp3", msg=repr(bad))
        # Y un modo desconocido es vídeo, como siempre.
        self.assertNotIn("--extract-audio", host.build_command(CONFIG, self.job(mode="otra"), None, "v"))

    def test_contenedor(self):
        box = lambda value: host.build_command(CONFIG, self.job(container=value), None, "v")  # noqa: E731
        self.assertEqual(box("mkv")[box("mkv").index("--merge-output-format") + 1], "mkv")
        self.assertEqual(box("mkv")[box("mkv").index("--remux-video") + 1], "mkv")
        for value in (None, "mp4", "avi", "mkv --exec x", 7):
            command = box(value)
            self.assertEqual(command[command.index("--merge-output-format") + 1], "mp4", msg=repr(value))
            self.assertNotIn("--remux-video", command)

    def test_subtitulos(self):
        command = host.build_command(CONFIG, self.job(subtitles=["es", "EN", "pt-BR", "es"]), None, "v")
        self.assertEqual(command[command.index("--sub-langs") + 1], "es.*,en.*,pt-br.*")
        self.assertIn("--embed-subs", command)
        self.assertIn("--ignore-errors", command)
        for bad in (None, [], "es", ["all"], ["es,--exec"], [".*"], [5], ["e"]):
            self.assertNotIn("--write-subs", host.build_command(CONFIG, self.job(subtitles=bad), None, "v"), msg=repr(bad))
        self.assertEqual(len(host.subtitle_langs(["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh"])), host.MAX_SUB_LANGS)
        # Con solo audio no hay dónde incrustarlos.
        self.assertNotIn("--write-subs", host.build_command(CONFIG, self.job(mode="audio", subtitles=["es"]), None, "v"))

    def test_la_salida_va_en_utf8_y_anuncia_las_partes(self):
        command = host.build_command(CONFIG, self.job(), None, "v")
        self.assertEqual(command[command.index("--encoding") + 1], "utf-8")
        self.assertIn(host.PLAN_TEMPLATE, command)
        self.assertLess(command.index(host.PLAN_TEMPLATE), command.index("--"))

    def test_calidad(self):
        pick = lambda h: host.build_command(CONFIG, self.job(maxHeight=h), None, "v")  # noqa: E731
        selector = lambda c: c[c.index("-f") + 1]  # noqa: E731
        self.assertEqual(selector(pick(720)), "bv*[height<=?720]+ba/b[height<=?720]/bv*+ba/b")
        self.assertEqual(selector(pick(180)), "bv*[height<=?180]+ba/b[height<=?180]/bv*+ba/b")
        for bad in (None, 50, 99999, "720", "720]+rm", -1, True, 720.5):
            self.assertEqual(selector(pick(bad)), "bv*+ba/b", msg=repr(bad))

    def test_idioma_del_audio(self):
        selector = lambda **job: (lambda c: c[c.index("-f") + 1])(host.build_command(CONFIG, self.job(**job), None, "v"))  # noqa: E731
        # Primero la pista en ese idioma (también escrito con tres letras); si no la hay, lo de siempre.
        self.assertEqual(
            selector(audioLangs=["es"], maxHeight=720),
            "bv*[height<=?720]+ba[language^=es]/bv*[height<=?720]+ba[language^=spa]/"
            "bv*[height<=?720]+ba/b[height<=?720]/bv*+ba/b",
        )
        self.assertEqual(selector(audioLangs=["en-US", "ja"]), "bv*+ba[language^=en-US]/bv*+ba[language^=ja]/bv*+ba[language^=jpn]/bv*+ba/b")
        self.assertEqual(selector(mode="audio", audioLangs=["fr"]), "ba[language^=fr]/ba[language^=fra]/ba[language^=fre]/" + host.AUDIO_SELECTOR)
        # Lo que no parece un código de idioma no llega al selector.
        for bad in (None, "es", ["es]+rm"], ["*"], [7], ["e"], ["es,en"]):
            self.assertEqual(selector(audioLangs=bad), "bv*+ba/b", msg=repr(bad))
        self.assertEqual(len(host.audio_langs(["aa", "bb", "cc", "dd", "ee", "ff"])), host.MAX_AUDIO_LANGS)


class Progress(unittest.TestCase):
    def parse(self, fields):
        return host.parse_progress(host.PROGRESS_PREFIX + fields)

    def test_por_fragmentos(self):
        p = self.parse("downloading|7168|NA|651612.0|1215180.1|12|3|12")
        self.assertEqual(p["percent"], 25.0)
        self.assertEqual(p["downloadedBytes"], 7168)
        self.assertEqual(p["totalBytes"], 651612)
        self.assertEqual(p["eta"], 12.0)

    def test_por_bytes(self):
        p = self.parse("downloading|359768|719537|NA|804351.2|0|NA|NA")
        self.assertEqual(p["percent"], 50.0)
        self.assertEqual(p["totalBytes"], 719537)

    def test_sin_datos_no_inventa_porcentaje(self):
        p = self.parse("downloading|1024|NA|NA|NA|NA|NA|NA")
        self.assertIsNone(p["percent"])
        self.assertIsNone(p["totalBytes"])

    def test_linea_rara(self):
        self.assertIsNone(self.parse("downloading|1|2"))

    def test_dice_que_parte_se_esta_bajando(self):
        self.assertEqual(self.parse("downloading|1|2|NA|NA|NA|1|4|137")["formatId"], "137")
        self.assertIsNone(self.parse("downloading|1|2|NA|NA|NA|1|4|NA")["formatId"])
        self.assertIsNone(self.parse("downloading|1|2|NA|NA|NA|1|4")["formatId"])


class Parts(unittest.TestCase):
    """Vídeo y audio por separado: el porcentaje recorre 0-100 una sola vez."""

    def plan(self, line):
        plan = host.Plan()
        plan.load(host.PLAN_PREFIX + line)
        return plan

    def test_una_sola_parte_no_cambia_nada(self):
        plan = self.plan("910|NA|NA")
        self.assertEqual([plan.overall("910", p) for p in (0.0, 40.0, 100.0)], [0.0, 40.0, 100.0])

    def test_dos_partes_sin_tamano_van_a_medias(self):
        plan = self.plan("0+1|[]|[]")
        seen = [plan.overall("0", 0.0), plan.overall("0", 50.0), plan.overall("0", 100.0),
                plan.overall("1", 0.0), plan.overall("1", 50.0), plan.overall("1", 100.0)]
        self.assertEqual(seen, [0.0, 25.0, 50.0, 50.0, 75.0, 100.0])

    def test_con_tamanos_se_reparte_en_proporcion(self):
        plan = self.plan("137+140|[900, 100]|[]")
        self.assertEqual(plan.overall("137", 50.0), 45.0)
        self.assertEqual(plan.overall("140", 50.0), 95.0)
        approx = self.plan("137+140|[]|[300.0, 100.0]")
        self.assertEqual(approx.overall("137", 100.0), 75.0)

    def test_tamanos_incompletos_o_raros_no_se_usan(self):
        for sizes in ("[900]", "[900, null]", "[900, 0]", '["a", "b"]', "[true, true]", "no es json", "{}"):
            plan = self.plan(f"137+140|{sizes}|NA")
            self.assertEqual(plan.weights, [1.0, 1.0], msg=sizes)

    def test_nunca_retrocede_ni_se_pasa(self):
        plan = self.plan("0+1|[]|[]")
        plan.overall("0", 80.0)
        self.assertEqual(plan.overall("0", 10.0), 40.0)
        # Más partes de las anunciadas: se queda en la última.
        plan.overall("1", 100.0)
        self.assertEqual(plan.overall("2", 100.0), 100.0)

    def test_sin_plan_ni_identificador_pasa_el_porcentaje_tal_cual(self):
        plan = host.Plan()
        self.assertEqual(plan.overall(None, 33.3), 33.3)
        self.assertIsNone(plan.overall(None, None))


class WorkFolder(unittest.TestCase):
    """La carpeta de trabajo de una descarga: lo único que ve yt-dlp del destino."""

    def test_es_privada_y_va_dentro_del_destino(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            work = host.make_work_dir(out)
            self.assertEqual(work.parent, out)
            self.assertTrue(work.name.startswith(f".offloader-{os.getpid()}-"))
            self.assertRegex(work.name, host.WORK_DIR_RE)
            if POSIX:
                self.assertEqual(work.stat().st_mode & 0o777, 0o700)

    def test_al_arrancar_se_borran_las_de_un_ayudante_muerto(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            dead = subprocess.Popen([sys.executable, "-c", "pass"])
            dead.wait()
            stale = out / f".offloader-{dead.pid}-abc"
            mine = out / f".offloader-{os.getpid()}-def"
            other = out / ".offloader-notas"
            for folder in (stale, mine, other):
                folder.mkdir()
            (stale / "Clase.mp4.part").write_text("medio vídeo")
            (out / "Clase.mp4").write_text("un vídeo del usuario")

            self.assertEqual(host.purge_work(out), 1)
            self.assertFalse(stale.exists())
            self.assertTrue(mine.exists(), "la de un ayudante vivo no se toca")
            self.assertTrue(other.exists(), "lo que no es nuestro no se toca")
            self.assertTrue((out / "Clase.mp4").exists())
            self.assertEqual(host.purge_work(out / "no-existe"), 0)

    def test_solo_cuentan_los_archivos_enteros(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for name in ("Clase [1].mp4", "Clase [1].mp4.part", "Clase [1].f1.mp4.part-Frag3", "Clase [1].mp4.ytdl", "Apuntes.pdf.part"):
                (work / name).touch()
            self.assertEqual([p.name for p in host.finished_files(work)], ["Clase [1].mp4"])
            self.assertEqual(host.finished_files(work / "no-existe"), [])

    def test_el_archivo_terminado_se_mueve_sin_pisar_nada(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            work = host.make_work_dir(out)
            (work / "Clase.mp4").write_text("nuevo")
            (work / "Clase.es.vtt").write_text("subtítulos")
            self.assertEqual(host.place(work / "Clase.mp4", out, "Clase"), out / "Clase.mp4")
            self.assertEqual(host.place(work / "Clase.es.vtt", out, "Clase"), out / "Clase.es.vtt")
            # Si mientras tanto apareció uno con ese nombre, no se pisa.
            (work / "Clase.mp4").write_text("otro")
            self.assertEqual(host.place(work / "Clase.mp4", out, "Clase"), out / "Clase (2).mp4")
            self.assertEqual((out / "Clase.mp4").read_text(), "nuevo")
            self.assertEqual((out / "Clase (2).mp4").read_text(), "otro")
            self.assertEqual(list(work.iterdir()), [])


class Failures(unittest.TestCase):
    def test_sin_descifrado_el_error_dice_que_instalar(self):
        with as_platform("linux"):
            message = host.explain_failure("ffmpeg exited with code 8", 1, needs_crypto=True)
            self.assertEqual(message, host.crypto_hint())
            self.assertIn("python-pycryptodomex", message)
        # En cada sistema, lo que se instala allí.
        with as_platform("mac"):
            self.assertIn("brew install yt-dlp", host.crypto_hint())
        with as_platform("win"):
            self.assertIn("winget install yt-dlp.yt-dlp", host.crypto_hint())

    def test_error_normal_se_pasa_tal_cual_y_recortado(self):
        self.assertEqual(host.explain_failure("HTTP Error 403: Forbidden", 1, False), "HTTP Error 403: Forbidden")
        self.assertEqual(host.explain_failure(None, 3, False), "yt-dlp terminó con código 3")
        self.assertEqual(len(host.explain_failure("x" * 5000, 1, False)), 600)

    def test_detecta_el_aviso_de_yt_dlp(self):
        warning = (
            "WARNING: The stream has AES-128 encryption and pycryptodomex is not available; "
            "extraction will be delegated to ffmpeg"
        )
        self.assertIn(host.DELEGATION_MARK, warning)

    def test_crypto_available_responde_un_booleano(self):
        self.assertIsInstance(host.crypto_available(), bool)

    def test_lee_lo_que_yt_dlp_dice_de_si_mismo(self):
        text = (
            "[debug] Command-line config: ['--ignore-config', '--verbose']\n"
            "[debug] yt-dlp version stable@2026.11.23 from yt-dlp/yt-dlp [696c0673e] (zip)\n"
            "[debug] Optional libraries: Cryptodome-3.23.0, certifi-2026.10.19, sqlite3-3.54.0\n"
            "\nUsage: yt-dlp [OPTIONS] URL [URL...]\n"
        )
        self.assertEqual(host.parse_probe(text), {"version": "2026.11.23", "crypto": True})
        without = text.replace("Cryptodome-3.23.0, ", "")
        self.assertEqual(host.parse_probe(without), {"version": "2026.11.23", "crypto": False})
        self.assertTrue(host.parse_probe("[debug] Optional libraries: Crypto-3.20.0")["crypto"])
        self.assertFalse(host.parse_probe("[debug] Optional libraries: none")["crypto"])
        # Si no dice nada, no se inventa: quien llama decide qué hacer.
        self.assertEqual(host.parse_probe("yt-dlp: error"), {"version": None, "crypto": None})
        self.assertEqual(host.parse_probe("[debug] yt-dlp version 2025.01.15 from x")["version"], "2025.01.15")

    def test_sin_yt_dlp_la_sonda_no_falla(self):
        probe = host.probe_ytdlp({"ytDlp": None})
        self.assertIsNone(probe["version"])
        self.assertIsInstance(probe["crypto"], bool)
        broken = host.probe_ytdlp({"ytDlp": str(Path(tempfile.gettempdir()) / "no-existe-yt-dlp")})
        self.assertIsNone(broken["version"])


class Platforms(unittest.TestCase):
    """Rutas y órdenes de cada sistema, comprobadas desde cualquiera."""

    def setUp(self):
        self._env = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        os.environ["HOME"] = os.environ["USERPROFILE"] = str(self.home)
        for name in ("XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "OFFLOADER_TMP"):
            os.environ.pop(name, None)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)
        self._tmp.cleanup()

    def test_configuracion(self):
        with as_platform("linux"):
            self.assertEqual(host.config_path(), self.home / ".config" / "offloader" / "config.json")
            os.environ["XDG_CONFIG_HOME"] = str(self.home / "cfg")
            self.assertEqual(host.config_path(), self.home / "cfg" / "offloader" / "config.json")
        with as_platform("mac"):
            self.assertEqual(
                host.config_path(), self.home / "Library" / "Application Support" / "Offloader" / "config.json"
            )
        with as_platform("win"):
            self.assertEqual(host.config_path(), self.home / "AppData" / "Roaming" / "Offloader" / "config.json")
            os.environ["APPDATA"] = str(self.home / "Roaming")
            self.assertEqual(host.config_path(), self.home / "Roaming" / "Offloader" / "config.json")

    def test_carpeta_de_destino(self):
        with as_platform("mac"):
            self.assertEqual(host.default_out_dir(), self.home / "Movies" / "Offloader")
        with as_platform("win"), mock.patch.object(host, "_windows_videos", return_value=None):
            self.assertEqual(host.default_out_dir(), self.home / "Videos" / "Offloader")
        with as_platform("win"), mock.patch.object(host, "_windows_videos", return_value=self.home / "Mis vídeos"):
            self.assertEqual(host.default_out_dir(), self.home / "Mis vídeos" / "Offloader")
        with as_platform("linux"), mock.patch.object(host, "_xdg_videos", return_value=None):
            self.assertEqual(host.default_out_dir(), self.home / "Videos" / "Offloader")

    def test_la_carpeta_de_destino_real_de_este_sistema_es_absoluta(self):
        self.assertTrue(host.default_out_dir().is_absolute())
        self.assertEqual(host.default_out_dir().name, "Offloader")

    def test_busca_las_herramientas_donde_el_navegador_no_mira(self):
        os.environ["PATH"] = os.pathsep.join(["/usr/bin", "/opt/homebrew/bin"])
        with as_platform("mac"):
            entries = host.search_path().split(os.pathsep)
            self.assertEqual(entries[:2], ["/usr/bin", "/opt/homebrew/bin"])
            self.assertIn("/usr/local/bin", entries)
            self.assertEqual(entries.count("/opt/homebrew/bin"), 1, "sin repetir lo que ya estaba")
            self.assertEqual(host.child_env()["PATH"], host.search_path())
        with as_platform("win"):
            self.assertIn(str(self.home / "AppData" / "Local" / "Microsoft" / "WinGet" / "Links"), host.extra_bin_dirs())
        with as_platform("linux"):
            self.assertEqual(host.search_path(), os.environ["PATH"])

    def test_encuentra_una_herramienta_en_esas_carpetas(self):
        bin_dir = self.home / "herramientas"
        bin_dir.mkdir()
        tool = bin_dir / ("mi-yt-dlp.exe" if os.name == "nt" else "mi-yt-dlp")
        tool.write_text("")
        tool.chmod(0o755)
        os.environ["PATH"] = str(self.home)
        self.assertIsNone(host.which("mi-yt-dlp"))
        with mock.patch.object(host, "extra_bin_dirs", return_value=[str(bin_dir)]):
            # normcase: Windows no distingue mayúsculas y devuelve la extensión como venga en PATHEXT (.EXE).
            self.assertEqual(os.path.normcase(host.which("mi-yt-dlp")), os.path.normcase(str(tool)))

    def test_las_cookies_solo_van_a_memoria_en_linux(self):
        os.environ["XDG_RUNTIME_DIR"] = str(self.home)
        with as_platform("mac"):
            self.assertFalse(host.cookies_in_memory())
            self.assertEqual(host.private_root(), Path(tempfile.gettempdir()) / "offloader")
        with as_platform("win"):
            self.assertFalse(host.cookies_in_memory())
        if POSIX:
            with as_platform("linux"):
                self.assertTrue(host.cookies_in_memory())
                self.assertEqual(host.private_root(), self.home / "offloader")

    def test_ensenar_el_archivo(self):
        video = self.home / "clase.mp4"
        video.touch()
        with as_platform("mac"):
            self.assertEqual(host.reveal_command(video), ["/usr/bin/open", "-R", str(video)])
            self.assertEqual(host.reveal_command(self.home), ["/usr/bin/open", str(self.home)])
        with as_platform("linux"), mock.patch.object(host, "which", return_value="/usr/bin/xdg-open"):
            self.assertEqual(host.reveal_command(video), ["/usr/bin/xdg-open", str(self.home)])
        with as_platform("linux"), mock.patch.object(host, "which", return_value=None):
            self.assertIsNone(host.reveal_command(video))

    def test_solo_se_ensena_lo_que_esta_en_la_carpeta_de_destino(self):
        out = self.home / "Videos"
        out.mkdir()
        (out / "clase.mp4").touch()
        (self.home / "secreto.txt").touch()
        before = self.home / "Antes"
        before.mkdir()
        (before / "vieja.mp4").touch()
        instance = host.Host.__new__(host.Host)
        instance.config = {"outDir": out, "recentDirs": [before]}
        with as_platform("linux"), mock.patch.object(host, "which", return_value="/usr/bin/xdg-open"), \
                mock.patch.object(host.subprocess, "Popen") as popen:
            instance.reveal(str(self.home / "secreto.txt"))
            instance.reveal(str(out / ".." / "secreto.txt"))
            instance.reveal(None)
            popen.assert_not_called()
            instance.reveal(str(out / "clase.mp4"))
            self.assertEqual(popen.call_args[0][0], ["/usr/bin/xdg-open", str(out.resolve())])
            # Lo que se bajó antes de cambiar de carpeta sigue pudiéndose enseñar.
            instance.reveal(str(before / "vieja.mp4"))
            self.assertEqual(popen.call_args[0][0], ["/usr/bin/xdg-open", str(before.resolve())])
            # Y la propia carpeta de destino, que es lo que abre el botón de las opciones.
            instance.reveal(str(out))
            self.assertEqual(popen.call_args[0][0], ["/usr/bin/xdg-open", str(out.resolve())])

    def test_sabe_si_un_proceso_sigue_vivo(self):
        self.assertTrue(host.process_alive(os.getpid()))
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        self.assertFalse(host.process_alive(dead.pid))

    def test_el_que_llama_desde_windows(self):
        # Chrome en Windows añade el identificador de su ventana.
        self.assertTrue(host.caller_allowed(
            ["host.py", "chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/", "--parent-window=1234"]
        ))
        self.assertFalse(host.caller_allowed(["host.py", "--parent-window=1234"]))

    def test_parar_un_proceso_y_a_sus_hijos(self):
        # Un proceso que lanza otro y los dos se quedan esperando: hay que parar a los dos.
        code = "import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); time.sleep(60)"
        process = subprocess.Popen([sys.executable, "-c", code], **host.spawn_options())
        time_limit = 10
        import time
        time.sleep(0.5)
        host.terminate_group(process)
        process.wait(timeout=time_limit)
        self.assertIsNotNone(process.poll())

    def test_el_estado_dice_sistema_y_capacidades(self):
        instance = host.Host.__new__(host.Host)
        instance.config = {"ytDlp": None, "ffmpeg": None, "sandboxed": False, "jsRuntime": None,
                           "outDir": self.home / "Vídeos", "recentDirs": [self.home / "Antes"]}  # fmt: skip
        instance._probe = {"version": "2026.11.23", "crypto": True}
        with as_platform("win"), mock.patch.object(host, "picker_commands", return_value=[("tk", ["x"])]):
            status = instance.status()
        self.assertEqual(status["platform"], "win")
        self.assertEqual(status["features"], ["audio", "container", "subtitles", "folder", "documents", "audiolang", "queue"])
        self.assertEqual(status["outDir"], str(self.home / "Vídeos"))
        self.assertEqual(status["recentDirs"], [str(self.home / "Antes")])
        self.assertGreater(status["freeBytes"], 0, "aunque la carpeta aún no exista, se mira dónde estará")
        self.assertIs(status["picker"], True)
        self.assertEqual(status["version"], host.VERSION)
        self.assertEqual((status["ytDlp"], status["crypto"], status["sandbox"]), ("2026.11.23", True, False))


class Isolation(unittest.TestCase):
    def setUp(self):
        self._env = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory()
        os.environ["OFFLOADER_TMP"] = self._tmp.name

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)
        self._tmp.cleanup()

    def test_la_carpeta_privada_es_solo_del_usuario(self):
        root = host.private_root()
        self.assertEqual(root, Path(self._tmp.name) / "offloader")
        if POSIX:  # en Windows los permisos van por ACL, no por modo
            self.assertEqual(root.stat().st_mode & 0o777, 0o700)

    def test_limpia_lo_que_dejo_un_ayudante_muerto(self):
        root = host.private_root()
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        stale = root / f"job-{dead.pid}-abc"
        mine = root / f"job-{os.getpid()}-def"
        other = root / "otra-cosa"
        for folder in (stale, mine, other):
            folder.mkdir()
        (stale / "cookies.txt").write_text("secreto")

        self.assertEqual(host.purge_stale(root), 1)
        self.assertFalse(stale.exists())
        self.assertTrue(mine.exists(), "lo de un ayudante vivo no se toca")
        self.assertTrue(other.exists(), "lo que no es nuestro no se toca")

    @unittest.skipUnless(POSIX, "bubblewrap solo existe en Linux")
    def test_el_sandbox_tapa_la_carpeta_personal_y_solo_abre_el_destino(self):
        os.environ["HOME"] = "/home/alguien"
        os.environ["XDG_RUNTIME_DIR"] = "/run/user/1234"
        out = Path("/home/alguien/Videos/Offloader")
        command = host.sandbox_command("/usr/bin/bwrap", out, "/run/user/1234/offloader/job-1-x")

        self.assertEqual(command[0], "/usr/bin/bwrap")
        self.assertEqual(command[-1], "--", "detrás va el comando de yt-dlp")
        self.assertIn("--die-with-parent", command)
        pairs = list(zip(command, command[1:], command[2:]))
        self.assertIn(("--ro-bind", "/", "/"), pairs)
        hidden = [command[i + 1] for i, arg in enumerate(command) if arg == "--tmpfs"]
        self.assertEqual(hidden, ["/tmp", "/home/alguien", "/run/user/1234"])
        writable = [command[i + 1] for i, arg in enumerate(command) if arg == "--bind"]
        self.assertEqual(writable, [str(out), "/run/user/1234/offloader/job-1-x"])
        # Lo escribible se monta después de tapar, o quedaría tapado también.
        self.assertGreater(command.index("--bind"), max(i for i, a in enumerate(command) if a == "--tmpfs"))
        # La red no se corta: hace falta para descargar.
        self.assertNotIn("--unshare-net", command)
        self.assertNotIn("--unshare-all", command)

    @unittest.skipUnless(POSIX, "bubblewrap solo existe en Linux")
    def test_de_la_carpeta_personal_solo_se_destapa_el_propio_programa(self):
        home = Path(self._tmp.name).resolve() / "casa"
        os.environ["HOME"] = str(home)
        local_bin = home / ".local" / "bin"
        local_bin.mkdir(parents=True)

        def program(path: Path) -> Path:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("#!/bin/sh\n")
            path.chmod(0o755)
            return path

        # Fuera de la carpeta personal no hay nada que destapar.
        self.assertEqual(host.home_visible(["/usr/bin/yt-dlp", None, "/usr/bin/ffmpeg"]), [])

        # Un ejecutable suelto: solo ese archivo, no la carpeta donde está.
        loose = program(local_bin / "ffmpeg")
        self.assertEqual(host.home_visible([str(loose)]), [str(loose)])

        # Instalado con pipx: el enlace de ~/.local/bin y el entorno virtual al que apunta.
        venv = home / ".local" / "share" / "pipx" / "venvs" / "yt-dlp"
        real = program(venv / "bin" / "yt-dlp")
        (venv / "pyvenv.cfg").write_text("home = /usr/bin\n")
        link = local_bin / "yt-dlp"
        link.symlink_to(real)
        self.assertEqual(host.home_visible([str(link)]), [str(link), str(venv)])

        # Un enlace hacia fuera de la carpeta personal: solo el enlace.
        outward = local_bin / "mi-ffmpeg"
        outward.symlink_to("/bin/sh")
        self.assertEqual(host.home_visible([str(outward)]), [str(outward)])

        # Una carpeta bin sin entorno virtual no se abre entera: ahí hay más cosas.
        visible = host.home_visible([str(link), str(loose), str(link)])
        self.assertEqual(visible, [str(link), str(venv), str(loose)])
        for path in visible:
            self.assertNotIn(path, (str(home), str(home / ".local"), str(local_bin)))

        # En la orden van en solo lectura, después de tapar y antes de lo escribible.
        out = home / "Videos" / "Offloader"
        command = host.sandbox_command("/usr/bin/bwrap", out, None, visible)
        tapado = max(i for i, arg in enumerate(command) if arg == "--tmpfs")
        for path in visible:
            at = next(i for i, arg in enumerate(command) if arg == "--ro-bind" and command[i + 1] == path)
            self.assertEqual(command[at + 2], path)
            self.assertGreater(at, tapado)
            self.assertLess(at, command.index("--bind"))
        self.assertEqual([command[i + 1] for i, arg in enumerate(command) if arg == "--bind"], [str(out)])

    @unittest.skipUnless(POSIX, "bubblewrap solo existe en Linux")
    def test_con_bubblewrap_de_verdad_un_yt_dlp_en_la_carpeta_personal_funciona(self):
        bwrap, real_ytdlp = host.which("bwrap"), host.which("yt-dlp")
        if not real_ytdlp or not host.sandbox_usable(bwrap):
            self.skipTest("hace falta bubblewrap utilizable y yt-dlp")
        home = Path(self._tmp.name).resolve() / "casa"
        for name in ("XDG_CONFIG_HOME", "XDG_RUNTIME_DIR"):
            os.environ.pop(name, None)
        os.environ["HOME"] = str(home)
        local_bin = home / ".local" / "bin"
        local_bin.mkdir(parents=True)
        config = home / ".config" / "offloader" / "config.json"
        config.parent.mkdir(parents=True)
        secret = home / "secreto.txt"
        secret.write_text("no se debe poder leer")

        def install(script: str) -> None:
            tool = local_bin / "yt-dlp"
            tool.write_text(script)
            tool.chmod(0o755)
            config.write_text(json.dumps({"ytDlp": str(tool), "outDir": str(home / "Videos")}))

        # Un ejecutable suelto en ~/.local/bin (aquí, un lanzador del yt-dlp del sistema):
        # aislado arranca, y de la carpeta personal no ve nada más.
        install(f'#!/bin/sh\n[ -e "{secret}" ] && exit 7\nexec "{real_ytdlp}" "$@"\n')
        running = host.Host()
        self.assertTrue(running.config["sandboxed"])
        self.assertEqual(running.config["visible"], [str(local_bin / "yt-dlp")])
        status = running.status()
        self.assertRegex(status["ytDlp"] or "", r"^\d{4}\.\d+\.\d+", "aislado tiene que arrancar igual")
        self.assertNotIn("problem", status)
        self.assertFalse(running.tool_hidden())

        # Uno que depende de más cosas de la carpeta personal (pip --user, un gestor de
        # versiones): no se abre nada más, y se explica en vez de decir "no lo encuentro".
        inner = home / "opt" / "yt-dlp-de-verdad"
        inner.parent.mkdir()
        inner.write_text(f'#!/bin/sh\nexec "{real_ytdlp}" "$@"\n')
        inner.chmod(0o755)
        install(f'#!/bin/sh\nexec "{inner}" "$@"\n')
        blocked = host.Host()
        status = blocked.status()
        self.assertIsNone(status["ytDlp"])
        self.assertTrue(blocked.tool_hidden())
        self.assertIn("carpeta personal", status["problem"])
        with mock.patch.object(host, "send") as sent:
            blocked.start({"type": "download", "id": "abc-123", "url": "https://academia.test/v.mp4", "name": "x"})
        message = sent.call_args[0][0]
        self.assertEqual(message["type"], "error")
        self.assertIn("pipx", message["message"])

        # Instalado con pipx: un entorno virtual de Python dentro de la carpeta personal,
        # con su enlace en ~/.local/bin. Se destapa el entorno, y con eso basta.
        importable = subprocess.run([sys.executable, "-c", "import yt_dlp"], capture_output=True, check=False)
        if importable.returncode != 0:
            return  # este Python no tiene yt-dlp como módulo: no se puede montar el entorno de prueba
        venv = home / ".local" / "share" / "pipx" / "venvs" / "yt-dlp"
        subprocess.run([sys.executable, "-m", "venv", "--system-site-packages", "--without-pip", str(venv)], check=True)
        entry = venv / "bin" / "yt-dlp"
        entry.write_text(f"#!{venv}/bin/python\nimport sys\nfrom yt_dlp import main\nsys.exit(main())\n")
        entry.chmod(0o755)
        link = local_bin / "yt-dlp"
        link.unlink()
        link.symlink_to(entry)
        config.write_text(json.dumps({"ytDlp": str(link), "outDir": str(home / "Videos")}))
        piped = host.Host()
        self.assertEqual(piped.config["visible"], [str(link), str(venv)])
        status = piped.status()
        self.assertRegex(status["ytDlp"] or "", r"^\d{4}\.\d+\.\d+", "el entorno de pipx tiene que arrancar aislado")
        self.assertNotIn("problem", status)

    @unittest.skipUnless(POSIX, "bubblewrap solo existe en Linux")
    def test_para_preguntar_la_version_el_sandbox_no_deja_escribir_en_ningun_sitio(self):
        os.environ["HOME"] = "/home/alguien"
        os.environ.pop("XDG_RUNTIME_DIR", None)
        command = host.sandbox_command("/usr/bin/bwrap", None, None)
        self.assertNotIn("--bind", command)
        self.assertEqual(command[-3:], ["--chdir", "/", "--"])
        self.assertIn(("--tmpfs", "/home/alguien"), list(zip(command, command[1:])))

    def test_en_macos_y_windows_no_se_busca_bubblewrap(self):
        for name in ("mac", "win"):
            with as_platform(name):
                self.assertIsNone(host.load_config()["bwrap"], msg=name)

    @unittest.skipUnless(POSIX, "usa un script de shell como motor de prueba")
    def test_un_motor_de_javascript_en_la_carpeta_personal_no_vale_dentro_del_sandbox(self):
        home = Path(self._tmp.name) / "casa"
        bin_home = home / ".local" / "bin"
        bin_home.mkdir(parents=True)
        node = bin_home / "node"
        node.write_text("#!/bin/sh\n")
        node.chmod(0o755)
        os.environ["HOME"] = str(home)
        os.environ["PATH"] = str(bin_home)

        self.assertIsNone(host.find_js_runtime(sandboxed=True))
        self.assertEqual(host.find_js_runtime(sandboxed=False), ("node", str(node)))

    def test_sin_bubblewrap_no_hay_sandbox(self):
        self.assertFalse(host.sandbox_usable(None))
        self.assertFalse(host.sandbox_usable("/no/existe/bwrap"))



class Folder(unittest.TestCase):
    """La carpeta de destino que se pide desde la extensión: qué se acepta y qué no."""

    def setUp(self):
        self._env = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(os.path.realpath(self._tmp.name)) / "casa"
        self.home.mkdir()
        os.environ["HOME"] = os.environ["USERPROFILE"] = str(self.home)
        os.environ["XDG_CONFIG_HOME"] = str(self.home / ".config")
        for name in ("APPDATA", "LOCALAPPDATA", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"):
            os.environ.pop(name, None)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)
        self._tmp.cleanup()

    def rejected(self, value) -> str:
        with self.assertRaises(host.Invalid, msg=repr(value)) as caught:
            host.check_folder(value)
        return str(caught.exception)

    def test_una_carpeta_normal_de_la_carpeta_personal_vale(self):
        self.assertEqual(host.check_folder(str(self.home / "Vídeos" / "Curso de redes")), self.home / "Vídeos" / "Curso de redes")
        self.assertEqual(host.check_folder(str(self.home)), self.home)
        self.assertEqual(host.check_folder("  " + str(self.home / "Cine") + "  "), self.home / "Cine", "sin los espacios de pegar")
        if POSIX:
            self.assertEqual(host.check_folder("~/Películas"), self.home / "Películas")

    def test_lo_que_no_es_una_ruta_completa_se_rechaza(self):
        for bad in (None, "", "   ", 7, ["/a"], "Videos", "./Videos", "a" * 2000, str(self.home / "a\nb"), str(self.home / "a\x00b")):
            self.rejected(bad)
        self.assertIn("ruta completa", self.rejected("Videos/Cursos"))

    def test_nada_de_carpetas_ocultas(self):
        # Ahí viven la configuración y los arranques automáticos de los programas.
        for hidden in (".config/autostart", ".ssh", ".local/bin", "Vídeos/.oculta", ".bashrc.d"):
            self.assertIn("oculta", self.rejected(str(self.home / hidden)), msg=hidden)

    @unittest.skipUnless(POSIX, "rutas de Linux y macOS")
    def test_ni_dando_un_rodeo_ni_por_un_enlace(self):
        self.assertIn("oculta", self.rejected(str(self.home / "Vídeos" / ".." / ".ssh")))
        (self.home / ".secreto").mkdir()
        (self.home / "Atajo").symlink_to(self.home / ".secreto")
        self.assertIn("oculta", self.rejected(str(self.home / "Atajo")), "cuenta la carpeta a la que se llega")
        # /usr y no /etc: en macOS /etc es a su vez un enlace a /private/etc. Con las reglas del
        # sistema en el que corre, porque el enlace se resuelve en el disco de verdad.
        (self.home / "Sistema").symlink_to("/usr")
        self.assertIn("sistema", self.rejected(str(self.home / "Sistema")))

    @unittest.skipUnless(sys.platform.startswith("linux"), "rutas de Linux")
    def test_en_linux_nada_del_sistema_pero_si_discos_montados(self):
        with as_platform("linux"):
            for system in ("/", "/etc", "/usr/share/cosas", "/var/lib", "/tmp/descargas", "/run/user/1000/x", "/opt/app", "/root"):
                self.assertIn("sistema", self.rejected(system), msg=system)
            for fine in ("/run/media/alguien/USB/Vídeos", "/mnt/datos/cine", "/media/disco/cursos", "/datos/vídeos"):
                self.assertEqual(host.check_folder(fine), Path(fine), msg=fine)

    @unittest.skipUnless(POSIX, "se simula con rutas de barra")
    def test_en_macos_solo_la_carpeta_personal_y_los_volumenes(self):
        with as_platform("mac"):
            self.assertEqual(host.check_folder(str(self.home / "Movies" / "Cursos")), self.home / "Movies" / "Cursos")
            self.assertIn("sistema", self.rejected(str(self.home / "Library" / "LaunchAgents")))
            self.assertIn("sistema", self.rejected("/Applications"))
            self.assertIn("sistema", self.rejected("/Volumes"))
            if sys.platform == "darwin" or not Path("/Volumes").exists():
                self.assertEqual(host.check_folder("/Volumes/Disco/Cine"), Path("/Volumes/Disco/Cine"))

    def test_en_windows_nada_de_windows_ni_de_los_programas(self):
        system = self.home.parent / "Windows"
        programs = self.home.parent / "Program Files"
        os.environ.update(SystemRoot=str(system), ProgramFiles=str(programs), APPDATA=str(self.home / "AppData" / "Roaming"))
        with as_platform("win"):
            self.assertIn("sistema", self.rejected(str(system / "System32")))
            self.assertIn("sistema", self.rejected(str(programs)))
            self.assertIn("sistema", self.rejected(str(self.home / "AppData" / "Roaming" / "Microsoft" / "Windows" / "Start Menu")))
            self.assertEqual(host.check_folder(str(self.home / "Videos")), self.home / "Videos")
            self.assertEqual(host.check_folder(str(self.home.parent / "Disco D" / "Cine")), self.home.parent / "Disco D" / "Cine")

    def test_se_crea_si_no_existe_y_tiene_que_poderse_escribir(self):
        target = self.home / "Vídeos" / "Curso nuevo"
        self.assertEqual(host.prepare_folder(str(target)), target)
        self.assertTrue(target.is_dir())
        (self.home / "nota.txt").write_text("hola")
        with self.assertRaises(host.Invalid) as caught:
            host.prepare_folder(str(self.home / "nota.txt"))
        self.assertIn("archivo", str(caught.exception))
        if POSIX and os.geteuid() != 0:
            locked = self.home / "Cerrada"
            locked.mkdir()
            locked.chmod(0o500)
            try:
                with self.assertRaises(host.Invalid) as caught:
                    host.prepare_folder(str(locked))
                self.assertIn("permiso", str(caught.exception))
            finally:
                locked.chmod(0o700)

    def host_with(self, out: Path, recent=()) -> "host.Host":
        instance = host.Host.__new__(host.Host)
        instance.config = {"outDir": out, "recentDirs": list(recent)}
        return instance

    def test_cambiarla_se_apunta_sin_tocar_el_resto_de_la_configuracion(self):
        with as_platform("linux"):
            config = host.config_path()
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"outDir": str(self.home / "Videos"), "ytDlp": "/opt/yt-dlp", "sandbox": False}))
            instance = self.host_with(self.home / "Videos")

            instance.use_folder(str(self.home / "Cine"))
            saved = json.loads(config.read_text(encoding="utf-8"))
            self.assertEqual(saved["outDir"], str(self.home / "Cine"))
            self.assertEqual(saved["recentDirs"], [str(self.home / "Videos")])
            self.assertEqual((saved["ytDlp"], saved["sandbox"]), ("/opt/yt-dlp", False), "lo demás sigue igual")
            self.assertEqual(instance.config["outDir"], self.home / "Cine")
            # Lo que se lee al arrancar es lo que se guardó.
            loaded = host.load_config()
            self.assertEqual((loaded["outDir"], loaded["recentDirs"]), (self.home / "Cine", [self.home / "Videos"]))
            self.assertEqual([p.name for p in config.parent.iterdir()], ["config.json"], "sin temporales olvidados")

    def test_las_anteriores_se_recuerdan_sin_repetir_y_con_tope(self):
        with as_platform("linux"):
            instance = self.host_with(self.home / "A")
            for name in ("B", "C", "A", "D", "E", "F", "G", "H"):
                instance.use_folder(str(self.home / name))
            self.assertEqual(instance.config["outDir"], self.home / "H")
            recent = [p.name for p in instance.config["recentDirs"]]
            self.assertEqual(recent, ["G", "F", "E", "D", "A"])
            self.assertEqual(len(recent), host.MAX_RECENT_DIRS)
            # Elegir la que ya está no cambia nada.
            instance.use_folder(str(self.home / "H"))
            self.assertEqual([p.name for p in instance.config["recentDirs"]], recent)

    def test_una_carpeta_que_no_vale_no_cambia_nada(self):
        with as_platform("linux"), mock.patch.object(host, "send") as send:
            instance = self.host_with(self.home / "Videos")
            instance.set_folder({"type": "set-folder", "id": "p1", "path": str(self.home / ".ssh")})
            reply = send.call_args[0][0]
            self.assertEqual((reply["type"], reply["id"], reply["ok"]), ("folder", "p1", False))
            self.assertIn("oculta", reply["error"])
            self.assertEqual(reply["outDir"], str(self.home / "Videos"), "sigue la de antes")
            self.assertFalse(host.config_path().exists())
            self.assertFalse((self.home / ".ssh").exists(), "ni siquiera se crea")

            instance.set_folder({"type": "set-folder", "id": "p2", "path": str(self.home / "Cine")})
            reply = send.call_args[0][0]
            self.assertEqual((reply["ok"], reply["outDir"], reply["recentDirs"]), (True, str(self.home / "Cine"), [str(self.home / "Videos")]))
            self.assertGreater(reply["freeBytes"], 0)
            with self.assertRaises(host.Invalid):
                instance.set_folder({"type": "set-folder", "id": "no vale", "path": str(self.home)})

    def test_espacio_libre(self):
        self.assertGreater(host.free_bytes(self.home / "aún" / "no" / "existe"), 0)


class Documents(unittest.TestCase):
    def test_solo_formatos_de_documento_conocidos(self):
        self.assertIsNone(host.document_format({"url": "https://a.test/v"}))
        self.assertEqual(host.document_format({"document": {"format": "pdf"}}), "pdf")
        self.assertEqual(host.document_format({"document": {"format": "pptx"}}), "pptx")
        for bad in ({"format": "exe"}, {"format": "sh"}, {"format": "pptm"}, {"format": "PDF"}, {"format": "../pdf"}, {}, "pdf", ["pdf"], True):
            with self.assertRaises(host.Invalid, msg=repr(bad)):
                host.document_format({"document": bad})
        for risky in ("exe", "bat", "sh", "desktop", "html", "js", "pptm", "docm", "xlsm", "zip"):
            self.assertNotIn(risky, host.DOCUMENT_FORMATS)

    def test_reconoce_cada_tipo_por_como_empieza(self):
        self.assertTrue(host.looks_like("pdf", b"%PDF-1.7\n..."))
        self.assertTrue(host.looks_like("pdf", b"\n\n  %PDF-1.4"), "un PDF puede traer relleno delante")
        self.assertFalse(host.looks_like("pdf", b"<!doctype html><title>Inicia sesion</title>"))
        self.assertTrue(host.looks_like("pptx", b"PK\x03\x04resto"))
        self.assertFalse(host.looks_like("pptx", b"%PDF-1.7"))
        self.assertTrue(host.looks_like("ppt", bytes.fromhex("d0cf11e0a1b11ae1") + b"..."))
        self.assertFalse(host.looks_like("doc", b"PK\x03\x04"))
        self.assertFalse(host.looks_like("pdf", b""))

    def test_las_cookies_acompanan_solo_a_su_sitio(self):
        with tempfile.TemporaryDirectory() as tmp:
            jar = Path(tmp) / "cookies.txt"
            jar.write_text(host.netscape_cookies([
                {"name": "sid", "value": "abc", "domain": "academia.test", "path": "/", "hostOnly": True, "httpOnly": True, "secure": True},
                {"name": "pref", "value": "es", "domain": ".academia.test", "path": "/"},
                {"name": "aula", "value": "7", "domain": "academia.test", "path": "/curso", "hostOnly": True},
                {"name": "vieja", "value": "x", "domain": "academia.test", "path": "/", "hostOnly": True, "expirationDate": 1000},
                {"name": "ajena", "value": "no", "domain": "banco.test", "path": "/", "hostOnly": True},
                {"name": "local", "value": "1", "domain": "127.0.0.1", "path": "/", "hostOnly": True, "secure": True},
            ]), encoding="utf-8")
            entries = host.cookie_entries(str(jar))
        header = lambda url: host.cookie_header(entries, url, now=2_000_000_000)  # noqa: E731
        self.assertEqual(header("https://academia.test/curso/apuntes.pdf"), "aula=7; sid=abc; pref=es")
        self.assertEqual(header("https://academia.test/otra"), "sid=abc; pref=es")
        self.assertEqual(header("https://academia.test/cursos"), "sid=abc; pref=es", "/curso no es /cursos")
        self.assertEqual(header("https://cdn.academia.test/a.pdf"), "pref=es", "las de un solo host no van al subdominio")
        self.assertEqual(header("http://academia.test/a.pdf"), "pref=es", "las seguras no van por http")
        self.assertIsNone(header("https://otro.test/a.pdf"))
        self.assertIsNone(header("https://malacademia.test/a.pdf"), "un dominio que solo acaba igual no es el mismo")
        self.assertEqual(header("https://banco.test/"), "ajena=no")
        self.assertEqual(header("http://127.0.0.1:8080/a.pdf"), "local=1", "el propio equipo cuenta como seguro")
        self.assertEqual(host.cookie_entries(None), [])

    def test_las_cookies_que_pone_un_salto_valen_para_el_siguiente(self):
        entries: list = []
        host.remember_cookies(entries, "https://docs.academia.test/export/1", [
            "permiso=si; Path=/; Secure; HttpOnly",
            "amplia=1; Domain=.academia.test; Path=/",
            "robada=1; Domain=banco.test",
            "sin-valor",
        ])
        header = lambda url: host.cookie_header(entries, url, now=0)  # noqa: E731
        self.assertEqual(header("https://docs.academia.test/descarga"), "permiso=si; amplia=1")
        self.assertEqual(header("https://cdn.academia.test/x"), "amplia=1")
        self.assertIsNone(header("https://banco.test/"), "un sitio no pone cookies a otro")
        # Y las puede retirar.
        host.remember_cookies(entries, "https://docs.academia.test/export/1", ["permiso=; Path=/; Max-Age=0"])
        self.assertEqual(header("https://docs.academia.test/descarga"), "amplia=1")

    def test_dice_que_paso_cuando_el_sitio_no_deja(self):
        self.assertIn("iniciar sesión", host.http_error_text(403))
        self.assertIn("404", host.http_error_text(404))
        self.assertIn("500", host.http_error_text(500))


PDF = b"%PDF-1.4\n" + b"contenido de prueba " * 4000 + b"\n%%EOF\n"
PPTX = b"PK\x03\x04" + bytes(range(256)) * 300


class DocumentServer(http.server.BaseHTTPRequestHandler):
    """Un sitio de prueba: documentos, uno tras iniciar sesión, redirecciones y trampas."""

    seen: list = []

    def log_message(self, *_args):
        pass

    def reply(self, status, body=b"", content_type="application/octet-stream", **headers):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        if "Content_Length" not in headers:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def do_GET(self):
        cookie = self.headers.get("Cookie", "")
        DocumentServer.seen.append({"path": self.path, "cookie": cookie, "referer": self.headers.get("Referer"), "agent": self.headers.get("User-Agent")})
        if self.path == "/apuntes.pdf":
            self.reply(200, PDF, "application/pdf")
        elif self.path == "/descarga?id=5":
            self.reply(200, PPTX, "application/octet-stream")
        elif self.path == "/privado/tema.pdf":
            if "sesion=valida" in cookie:
                self.reply(200, PDF, "application/pdf")
            else:
                self.reply(403, b"No", "text/plain")
        elif self.path == "/ir":
            self.reply(302, Location="/pase", Set_Cookie="pase=1; Path=/")
        elif self.path == "/pase":
            if "pase=1" in cookie:
                self.reply(307, Location="/apuntes.pdf")
            else:
                self.reply(403)
        elif self.path == "/bucle":
            self.reply(302, Location="/bucle")
        elif self.path == "/a-un-archivo":
            self.reply(302, Location="file:///etc/passwd")
        elif self.path == "/login.pdf":
            self.reply(200, b"<!doctype html><title>Inicia sesion</title>" + b" " * 2000, "text/html; charset=utf-8")
        elif self.path == "/disfrazado.pdf":
            self.reply(200, b"<html><body>Inicia sesion</body></html>" + b" " * 2000, "application/pdf")
        elif self.path == "/otro.pdf":
            self.reply(200, PPTX, "application/pdf")
        elif self.path == "/cortado.pdf":
            self.reply(200, PDF[:5000], "application/pdf", Content_Length=str(len(PDF)))
        elif self.path == "/vacio.pdf":
            self.reply(200, b"", "application/pdf")
        else:
            self.reply(404, b"No existe", "text/plain")


class Fetching(unittest.TestCase):
    """La descarga de un documento, contra un servidor de verdad en este equipo."""

    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DocumentServer)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.work = Path(self._tmp.name)
        DocumentServer.seen.clear()
        self.progress: list = []
        # Sin el proxy que pueda tener el equipo: el servidor está aquí mismo.
        patcher = mock.patch.dict(os.environ, {"no_proxy": "*", "NO_PROXY": "*"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self._tmp.cleanup()

    def fetch(self, path, kind="pdf", **extra):
        spec = {"url": self.base + path, "format": kind, "dest": str(self.work / f"doc.{kind}"), **extra}
        return host.fetch_document(spec, lambda done, total: self.progress.append((done, total)))

    def failure(self, path, kind="pdf", **extra) -> str:
        with self.assertRaises(host.FetchError) as caught:
            self.fetch(path, kind, **extra)
        self.assertEqual(list(self.work.iterdir()), [], "un fallo no deja nada a medias")
        return str(caught.exception)

    def test_baja_un_pdf_y_va_diciendo_cuanto_lleva(self):
        path = self.fetch("/apuntes.pdf", headers={"referer": "https://academia.test/clase/1", "userAgent": "Mozilla/5.0 Prueba"})
        self.assertEqual(Path(path).read_bytes(), PDF)
        self.assertEqual([p.name for p in self.work.iterdir()], ["doc.pdf"], "sin restos .part")
        self.assertEqual(self.progress[-1], (len(PDF), len(PDF)))
        self.assertEqual(self.progress, sorted(self.progress))
        request = DocumentServer.seen[-1]
        self.assertEqual((request["referer"], request["agent"], request["cookie"]), ("https://academia.test/clase/1", "Mozilla/5.0 Prueba", ""))

    def test_una_direccion_sin_extension_tambien(self):
        self.assertEqual(Path(self.fetch("/descarga?id=5", "pptx")).read_bytes(), PPTX)

    def test_con_la_sesion_del_usuario(self):
        self.assertIn("iniciar sesión", self.failure("/privado/tema.pdf"))
        jar = self.work.parent / "cookies.txt"
        jar.write_text(host.netscape_cookies([{"name": "sesion", "value": "valida", "domain": "127.0.0.1", "path": "/", "hostOnly": True, "httpOnly": True}]))
        try:
            self.assertEqual(Path(self.fetch("/privado/tema.pdf", cookies=str(jar))).read_bytes(), PDF)
        finally:
            jar.unlink()

    def test_sigue_redirecciones_con_las_cookies_que_ponen(self):
        self.assertEqual(Path(self.fetch("/ir")).read_bytes(), PDF)
        self.assertEqual([r["path"] for r in DocumentServer.seen], ["/ir", "/pase", "/apuntes.pdf"])

    def test_pero_no_sin_fin_ni_fuera_de_http(self):
        self.assertIn("demasiadas veces", self.failure("/bucle"))
        self.assertEqual(len(DocumentServer.seen), host.MAX_REDIRECTS + 1)
        self.assertIn("no se puede descargar", self.failure("/a-un-archivo"))

    def test_una_pagina_web_no_es_un_documento(self):
        self.assertEqual(self.failure("/login.pdf"), host.HTML_INSTEAD)
        self.assertEqual(self.failure("/disfrazado.pdf"), host.HTML_INSTEAD, "aunque el sitio diga que es un PDF")
        self.assertIn("no es un archivo PDF", self.failure("/otro.pdf"))
        self.assertIn("no es un archivo PDF", self.failure("/vacio.pdf"))

    def test_errores_del_sitio_y_cortes(self):
        self.assertIn("404", self.failure("/no-existe.pdf"))
        self.assertIn("se cortó", self.failure("/cortado.pdf"))

    def test_lo_que_no_es_http_ni_un_formato_conocido_no_se_intenta(self):
        for spec in ({"url": "file:///etc/passwd", "format": "pdf", "dest": "x"}, {"url": self.base + "/apuntes.pdf", "format": "exe", "dest": "x"},
                     {"url": self.base + "/apuntes.pdf", "format": "pdf"}):  # fmt: skip
            with self.assertRaises(host.FetchError, msg=repr(spec)):
                host.fetch_document(spec, lambda *_: None)
        self.assertEqual(DocumentServer.seen, [])

    def test_sin_servidor_lo_dice(self):
        closed = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DocumentServer)
        port = closed.server_address[1]
        closed.server_close()
        with self.assertRaises(host.FetchError) as caught:
            host.fetch_document({"url": f"http://127.0.0.1:{port}/a.pdf", "format": "pdf", "dest": str(self.work / "a.pdf")}, lambda *_: None)
        self.assertIn("No se pudo conectar", str(caught.exception))

    def child(self, spec, sandboxed=False):
        """Lanza `--fetch` como lo lanza el ayudante y devuelve (código, líneas)."""
        config = {"sandboxed": sandboxed, "bwrap": shutil.which("bwrap")}
        command, visible = host.fetch_runner(config)
        if sandboxed:
            command = host.sandbox_command(config["bwrap"], self.work, None, visible) + command
        env = {**os.environ, "no_proxy": "*", "NO_PROXY": "*"}
        result = subprocess.run(command, input=json.dumps(spec), capture_output=True, text=True, encoding="utf-8", timeout=60, env=env)
        return result.returncode, result.stdout.splitlines()

    def test_en_un_proceso_aparte_habla_como_yt_dlp(self):
        dest = self.work / "Tema 1.pdf"
        code, lines = self.child({"url": self.base + "/apuntes.pdf", "format": "pdf", "dest": str(dest)})
        self.assertEqual(code, 0, lines)
        self.assertEqual(lines[-1], host.FILE_PREFIX + str(dest))
        last = host.parse_progress(next(line for line in reversed(lines) if line.startswith(host.PROGRESS_PREFIX)))
        self.assertEqual((last["percent"], last["downloadedBytes"], last["totalBytes"]), (100.0, len(PDF), len(PDF)))
        self.assertEqual(dest.read_bytes(), PDF)

        code, lines = self.child({"url": self.base + "/login.pdf", "format": "pdf", "dest": str(dest.with_name("otro.pdf"))})
        self.assertEqual((code, lines), (1, ["ERROR: " + host.HTML_INSTEAD]))
        code, lines = self.child(["no", "es", "una", "petición"])
        self.assertEqual((code, lines), (1, ["ERROR: Petición ilegible"]))

    @unittest.skipUnless(sys.platform.startswith("linux") and host.sandbox_usable(shutil.which("bwrap")), "hace falta bubblewrap")
    def test_aislado_solo_puede_escribir_en_su_carpeta_de_trabajo(self):
        dest = self.work / "aislado.pdf"
        code, lines = self.child({"url": self.base + "/apuntes.pdf", "format": "pdf", "dest": str(dest)}, sandboxed=True)
        self.assertEqual(code, 0, lines)
        self.assertEqual(dest.read_bytes(), PDF)
        # Fuera de ella no deja nada, ni en la carpeta personal ni junto a la de trabajo: lo que
        # ve ahí dentro es una copia vacía en memoria, que desaparece con él.
        for outside in (Path.home() / "offloader-prueba-fuera.pdf", self.work.parent / "offloader-prueba-fuera.pdf"):
            self.child({"url": self.base + "/apuntes.pdf", "format": "pdf", "dest": str(outside)}, sandboxed=True)
            self.assertFalse(outside.exists(), outside)
        # Y lo que hay en la carpeta personal no lo ve: ni siquiera sabe qué carpetas tiene.
        command = host.sandbox_command(shutil.which("bwrap"), self.work, None, host.fetch_runner({"sandboxed": True})[1])
        listing = subprocess.run(command + ["ls", "-A", str(Path.home())], capture_output=True, text=True, timeout=30)
        seen = set(listing.stdout.split())
        self.assertFalse(seen & {".ssh", ".config", ".mozilla", "Documents", "Videos"}, seen)

    def test_con_que_se_lanza(self):
        plain = host.fetch_runner({"sandboxed": False})
        self.assertEqual(plain, ([sys.executable, "-I", host.own_script(), "--fetch"], []))
        command, visible = host.fetch_runner({"sandboxed": True})
        self.assertIn(host.own_script(), visible, "dentro del sandbox el script se destapa en solo lectura")
        # Con el Python en la carpeta personal (pyenv, mise…) se usa el del sistema, o no se puede.
        with mock.patch.object(host.sys, "executable", str(Path.home() / ".pyenv" / "bin" / "python3")):
            with mock.patch.object(host, "SYSTEM_PYTHONS", ()):
                self.assertIsNone(host.fetch_runner({"sandboxed": True}))
            if POSIX and os.path.isfile("/usr/bin/python3"):
                self.assertEqual(host.fetch_runner({"sandboxed": True})[0][0], "/usr/bin/python3")


class Queue(unittest.TestCase):
    def test_como_mucho_tres_a_la_vez_y_por_orden_de_llegada(self):
        slots = host.Slots(2)
        order: list = []
        release = threading.Event()

        def job(name):
            if slots.acquire(name, lambda: False, lambda: order.append(f"{name} espera")):
                order.append(f"{name} entra")
                release.wait(5)
                slots.release()

        threads = []
        for name in ("a", "b", "c", "d"):
            thread = threading.Thread(target=job, args=(name,))
            thread.start()
            threads.append(thread)
            time.sleep(0.15)
        self.assertEqual(order, ["a entra", "b entra", "c espera", "d espera"])
        self.assertEqual((slots.active, len(slots.waiting)), (2, 2))
        release.set()
        for thread in threads:
            thread.join(5)
        self.assertEqual(order[4:], ["c entra", "d entra"])
        self.assertEqual((slots.active, slots.waiting), (0, []))

    def test_cancelar_mientras_espera_suelta_el_turno(self):
        slots = host.Slots(1)
        self.assertTrue(slots.acquire("a", lambda: False))
        cancelled = threading.Event()
        result: list = []
        waiter = threading.Thread(target=lambda: result.append(slots.acquire("b", cancelled.is_set)))
        waiter.start()
        time.sleep(0.2)
        cancelled.set()
        waiter.join(5)
        self.assertEqual(result, [False])
        self.assertEqual((slots.active, slots.waiting), (1, []))
        slots.release()
        self.assertTrue(slots.acquire("c", lambda: False))

    def start(self, instance, **extra):
        with mock.patch.object(host, "send") as send, mock.patch.object(host.Download, "start"):
            instance.start({"type": "download", "id": f"j{len(instance.downloads)}-{len(extra)}-{time.monotonic_ns()}", "url": "https://a.test/v", **extra})
        return send.call_args[0][0] if send.called else None

    def busy_host(self, alive: int) -> "host.Host":
        instance = host.Host.__new__(host.Host)
        instance.config = {**CONFIG, "sandboxed": False}
        instance._probe = {"version": "1", "crypto": True}
        instance.slots = host.Slots(host.MAX_ACTIVE_DOWNLOADS)
        instance.fetcher = (["python3"], [])
        instance.downloads = {f"vivo{n}": mock.Mock(is_alive=lambda: True) for n in range(alive)}
        return instance

    def test_sin_pedir_cola_la_cuarta_se_rechaza_como_siempre(self):
        instance = self.busy_host(host.MAX_ACTIVE_DOWNLOADS)
        error = self.start(instance)
        self.assertEqual(error["type"], "error")
        self.assertIn("3 descargas en marcha", error["message"])

    def test_pidiendo_cola_espera_su_turno_hasta_un_tope(self):
        instance = self.busy_host(host.MAX_ACTIVE_DOWNLOADS)
        self.assertIsNone(self.start(instance, queue=True))
        self.assertEqual(len(instance.downloads), host.MAX_ACTIVE_DOWNLOADS + 1)
        full = self.busy_host(host.MAX_ACTIVE_DOWNLOADS + host.MAX_QUEUED_DOWNLOADS)
        self.assertIn("demasiadas descargas en cola", self.start(full, queue=True)["message"])

    def test_un_documento_no_necesita_yt_dlp_pero_si_un_formato_valido(self):
        instance = self.busy_host(0)
        instance.config["ytDlp"] = None
        self.assertIn("yt-dlp", self.start(instance)["message"])
        self.assertIsNone(self.start(instance, document={"format": "pdf"}))
        self.assertIn("no se puede descargar", self.start(instance, document={"format": "exe"})["message"])
        instance.fetcher = None
        self.assertEqual(self.start(instance, document={"format": "pdf"})["message"], host.NO_FETCH_HINT)

    def test_solo_se_avisa_de_la_cola_a_quien_la_pidio(self):
        with mock.patch.object(host, "send") as send:
            host.Download(CONFIG, {"id": "a", "queue": True}, host.Slots(1))._queued()
            self.assertEqual(send.call_args[0][0], {"type": "progress", "id": "a", "stage": "queued"})
            send.reset_mock()
            host.Download(CONFIG, {"id": "b"}, host.Slots(1))._queued()
            send.assert_not_called()


class Picker(unittest.TestCase):
    """El diálogo de carpetas del sistema: con qué se abre y cómo se entiende su respuesta."""

    def setUp(self):
        self._env = dict(os.environ)
        os.environ.pop("OFFLOADER_PICKER", None)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)

    def names(self, **available):
        tools = available.pop("tools", ())
        with mock.patch.object(host, "which", side_effect=lambda name: f"/usr/bin/{name}" if name in tools else None), \
                mock.patch.object(host, "tk_usable", return_value=available.get("tk", False)), \
                mock.patch.object(host.importlib.util, "find_spec", side_effect=lambda name: object() if available.get(name) else None), \
                mock.patch.object(host.os.path, "isfile", return_value=True):
            return host.picker_commands("/home/alguien/Vídeos")

    def test_en_linux_primero_el_portal_y_luego_lo_que_haya(self):
        with as_platform("linux"):
            os.environ["XDG_CURRENT_DESKTOP"] = "Hyprland"
            found = self.names(gi=True, tools=("zenity", "kdialog"), tk=True)
            self.assertEqual([name for name, _ in found], ["portal", "zenity", "kdialog", "tk"])
            self.assertEqual(found[0][1][1:], ["-I", host.own_script(), "--pick", "portal", "/home/alguien/Vídeos"])
            self.assertEqual(found[1][1], ["/usr/bin/zenity", "--file-selection", "--directory", "--title", host.PICK_TITLE,
                                           "--filename", "/home/alguien/Vídeos" + os.sep])  # fmt: skip
            self.assertEqual(found[2][1][-2:], ["--getexistingdirectory", "/home/alguien/Vídeos"])
            os.environ["XDG_CURRENT_DESKTOP"] = "KDE"
            self.assertEqual([name for name, _ in self.names(tools=("zenity", "kdialog"))], ["kdialog", "zenity"])
            self.assertEqual(self.names(), [], "sin nada instalado no hay diálogo: se escribe la ruta")

    def test_en_macos_y_windows_el_del_sistema(self):
        with as_platform("mac"):
            found = self.names(tk=True)
            self.assertEqual([name for name, _ in found], ["osascript", "tk"])
            command = found[0][1]
            self.assertEqual(command[0], "/usr/bin/osascript")
            # La carpeta y el título van como argumentos, nunca dentro del texto del guion.
            self.assertEqual(command[-2:], ["/home/alguien/Vídeos", host.PICK_TITLE])
            self.assertFalse(any("alguien" in part for part in command[:-2]))
        with as_platform("win"):
            os.environ["SystemRoot"] = r"C:\Windows"
            found = self.names(tk=True)
            self.assertEqual([name for name, _ in found], ["tk", "powershell"])
            self.assertEqual(found[1][1][-1], host.POWERSHELL_PICK)
            self.assertNotIn("alguien", host.POWERSHELL_PICK)
            self.assertEqual([name for name, _ in self.names()], ["powershell"])

    def test_se_puede_forzar_una_forma_para_las_pruebas(self):
        with as_platform("linux"):
            os.environ["OFFLOADER_PICKER"] = "zenity"
            self.assertEqual([name for name, _ in self.names(gi=True, tools=("zenity", "kdialog"))], ["zenity"])

    def test_como_se_entiende_el_final_de_cada_dialogo(self):
        outcome = host.picker_outcome
        self.assertEqual(outcome("zenity", 0, "/home/a/Cine\n", ""), ("ok", "/home/a/Cine"))
        self.assertEqual(outcome("zenity", 0, " /home/a/Con espacio \r\n", ""), ("ok", " /home/a/Con espacio "))
        self.assertEqual(outcome("zenity", 1, "", ""), ("cancelled", ""))
        self.assertEqual(outcome("zenity", 1, "", "Gtk-WARNING: cannot open display: "), ("unavailable", ""))
        self.assertEqual(outcome("zenity", 127, "", ""), ("unavailable", ""))
        self.assertEqual(outcome("portal", 1, "", ""), ("cancelled", ""))
        self.assertEqual(outcome("portal", 3, "", ""), ("unavailable", ""))
        self.assertEqual(outcome("osascript", 1, "", "execution error: User canceled. (-128)"), ("cancelled", ""))
        self.assertEqual(outcome("osascript", 1, "", "syntax error"), ("unavailable", ""))
        self.assertEqual(outcome("powershell", 1, "", ""), ("cancelled", ""))
        self.assertEqual(outcome("tk", 0, "", ""), ("cancelled", ""))

    @unittest.skipUnless(POSIX, "el diálogo de mentira es un guion de shell")
    def test_abre_el_dialogo_y_prueba_el_siguiente_si_uno_no_funciona(self):
        with tempfile.TemporaryDirectory() as tmp:
            chosen = Path(tmp) / "Elegida con espacios y ñ"
            broken = Path(tmp) / "roto"
            broken.write_text("#!/bin/sh\necho 'cannot open display' >&2\nexit 1\n")
            working = Path(tmp) / "bueno"
            working.write_text(f"#!/bin/sh\nsleep 0.3\nprintf '%s\\n' \"$OFFLOADER_PICK_START -> {chosen}\"\n")
            cancel = Path(tmp) / "cancela"
            cancel.write_text("#!/bin/sh\nexit 1\n")
            for script in (broken, working, cancel):
                script.chmod(0o755)
            beats: list = []
            holder: dict = {}
            with mock.patch.object(host, "picker_commands", return_value=[("zenity", [str(broken)]), ("zenity", [str(working)])]), \
                    mock.patch.object(host, "HEARTBEAT_INTERVAL", 0.1):
                self.assertEqual(host.run_picker("/inicio", lambda: beats.append(1), holder), ("ok", f"/inicio -> {chosen}"))
            self.assertGreaterEqual(len(beats), 1, "mientras está abierto se avisa de que sigue esperando")
            self.assertIsNone(holder["process"])
            with mock.patch.object(host, "picker_commands", return_value=[("zenity", [str(cancel)]), ("zenity", [str(working)])]):
                self.assertEqual(host.run_picker("/inicio"), ("cancelled", ""), "cancelar no abre otro diálogo")
            with mock.patch.object(host, "picker_commands", return_value=[("zenity", [str(broken)]), ("kdialog", ["/no/existe"])]):
                self.assertEqual(host.run_picker("/inicio"), ("unavailable", ""))

    def picking_host(self, home: Path) -> "host.Host":
        instance = host.Host.__new__(host.Host)
        instance.config = {"outDir": home / "Videos", "recentDirs": []}
        instance._pick_lock = threading.Lock()
        instance._picking = False
        instance._picker = {"process": None}
        return instance

    def test_lo_elegido_en_el_dialogo_tambien_se_valida(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"HOME": tmp, "USERPROFILE": tmp, "XDG_CONFIG_HOME": str(Path(tmp) / ".config")}), \
                as_platform("linux"), mock.patch.object(host, "send") as send:
            home = Path(os.path.realpath(tmp))
            instance = self.picking_host(home)
            answers = iter([("ok", str(home / "Cine")), ("ok", str(home / ".ssh")), ("cancelled", ""), ("unavailable", "")])
            with mock.patch.object(host, "run_picker", side_effect=lambda *_a, **_k: next(answers)):
                replies = []
                for request in ("p1", "p2", "p3", "p4"):
                    instance._pick(request)
                    replies.append(send.call_args[0][0])
            self.assertEqual((replies[0]["ok"], replies[0]["outDir"]), (True, str(home / "Cine")))
            self.assertEqual(replies[1]["ok"], False)
            self.assertIn("oculta", replies[1]["error"])
            self.assertEqual((replies[2]["ok"], replies[2].get("cancelled")), (False, True))
            self.assertEqual(replies[3]["error"], host.NO_PICKER_HINT)
            self.assertEqual(replies[3]["outDir"], str(home / "Cine"), "un diálogo que no se abre no cambia la carpeta")
            self.assertFalse(instance._picking)

    def test_solo_un_dialogo_a_la_vez(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(host, "send") as send:
            instance = self.picking_host(Path(tmp))
            instance._picking = True
            instance.pick_folder({"type": "pick-folder", "id": "p1"})
            self.assertIn("Ya hay un diálogo", send.call_args[0][0]["error"])
            with self.assertRaises(host.Invalid):
                instance.pick_folder({"type": "pick-folder", "id": "../x"})


# Un portal de escritorio de mentira: contesta a `OpenFile` lo que se le diga y apunta qué se le pidió.
FAKE_PORTAL = r"""
import json
import sys

from gi.repository import Gio, GLib

XML = (
    '<node><interface name="org.freedesktop.portal.FileChooser"><method name="OpenFile">'
    '<arg type="s" name="parent_window" direction="in"/><arg type="s" name="title" direction="in"/>'
    '<arg type="a{sv}" name="options" direction="in"/><arg type="o" name="handle" direction="out"/>'
    "</method></interface></node>"
)
answer, record = sys.argv[1], sys.argv[2]
loop = GLib.MainLoop()


def on_call(connection, sender, _path, _interface, _method, parameters, invocation):
    _parent, title, options = parameters.unpack()
    token = options.get("handle_token", "sin-token")
    folder = bytes(options.get("current_folder", [])).rstrip(b"\0").decode()
    with open(record, "w", encoding="utf-8") as handle:
        json.dump({"title": title, "directory": options.get("directory"), "folder": folder}, handle)
    path = "/org/freedesktop/portal/desktop/request/" + sender.lstrip(":").replace(".", "_") + "/" + token
    if answer.startswith("antiguo:"):
        path = "/org/freedesktop/portal/desktop/request/antiguo/1"
    invocation.return_value(GLib.Variant("(o)", (path,)))

    def respond():
        kind, _, uri = answer.partition(":")
        code = {"cancelar": 1, "fallo": 2}.get(kind, 0)
        results = {"uris": GLib.Variant("as", [uri])} if code == 0 else {}
        connection.emit_signal(
            sender, path, "org.freedesktop.portal.Request", "Response", GLib.Variant("(ua{sv})", (code, results))
        )
        return False

    GLib.timeout_add(150, respond)


def on_bus(connection, _name):
    interface = Gio.DBusNodeInfo.new_for_xml(XML).interfaces[0]
    connection.register_object("/org/freedesktop/portal/desktop", interface, on_call, None, None)


Gio.bus_own_name(
    Gio.BusType.SESSION, "org.freedesktop.portal.Desktop", Gio.BusNameOwnerFlags.NONE,
    on_bus, lambda *_: print("listo", flush=True), lambda *_: loop.quit(),
)
loop.run()
"""

# Arranca el portal de mentira y, cuando ya responde, pide la carpeta como lo hace el ayudante.
PORTAL_RUN = r"""
import json
import subprocess
import sys

service, script, answer, record, start = sys.argv[1:6]
portal = None
if answer != "sin-portal":
    portal = subprocess.Popen([sys.executable, "-I", service, answer, record], stdout=subprocess.PIPE, text=True)
try:
    if portal and portal.stdout.readline().strip() != "listo":
        print(json.dumps({"error": "el portal de prueba no arrancó"}))
        sys.exit(0)
    result = subprocess.run([sys.executable, "-I", script, "--pick", "portal", start], capture_output=True, timeout=40)
    print(json.dumps({"code": result.returncode, "out": result.stdout.decode("utf-8")}))
finally:
    if portal:
        portal.kill()
"""

# Un bus de sesión aparte y sin activación de servicios: así no puede arrancar el portal de verdad.
PRIVATE_BUS = """<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy>
</busconfig>
"""


def gi_usable() -> bool:
    try:
        check = [sys.executable, "-I", "-c", "from gi.repository import Gio, GLib"]
        return subprocess.run(check, capture_output=True, timeout=30).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


@unittest.skipUnless(
    sys.platform.startswith("linux") and shutil.which("dbus-run-session") and gi_usable(),
    "hacen falta D-Bus y python-gobject",
)
class Portal(unittest.TestCase):
    """El diálogo de carpetas del escritorio, contra un portal de mentira en un bus aparte."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        for name, text in (("portal.py", FAKE_PORTAL), ("run.py", PORTAL_RUN), ("bus.conf", PRIVATE_BUS)):
            (self.tmp / name).write_text(text, encoding="utf-8")
        self.start = self.tmp / "Vídeos de antes"
        self.start.mkdir()

    def tearDown(self):
        self._tmp.cleanup()

    def pick(self, answer: str) -> dict:
        record = self.tmp / "pedido.json"
        result = subprocess.run(
            ["dbus-run-session", f"--config-file={self.tmp / 'bus.conf'}", "--", sys.executable, "-I", str(self.tmp / "run.py"),
             str(self.tmp / "portal.py"), host.own_script(), answer, str(record), str(self.start)],  # fmt: skip
            capture_output=True, text=True, encoding="utf-8", timeout=90,
        )  # fmt: skip
        self.assertEqual(result.returncode, 0, result.stderr)
        outcome = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertNotIn("error", outcome, result.stderr)
        outcome["asked"] = json.loads(record.read_text(encoding="utf-8")) if record.exists() else None
        return outcome

    def test_devuelve_la_carpeta_elegida_y_pide_lo_que_debe(self):
        chosen = self.tmp / "Cine con espacios y ñ"
        chosen.mkdir()
        outcome = self.pick("ok:" + chosen.as_uri())
        self.assertEqual((outcome["code"], outcome["out"]), (0, str(chosen)))
        self.assertEqual(
            outcome["asked"],
            {"title": host.PICK_TITLE, "directory": True, "folder": str(self.start)},
            "pide carpetas, no archivos, y empieza en la de ahora",
        )
        self.assertEqual(host.picker_outcome("portal", outcome["code"], outcome["out"], ""), ("ok", str(chosen)))

    def test_cancelar_un_fallo_y_un_portal_antiguo(self):
        self.assertEqual(self.pick("cancelar:")["code"], 1)
        self.assertEqual(self.pick("fallo:")["code"], 3, "si el portal no puede abrirlo se prueba otra forma")
        chosen = self.tmp / "Otra"
        chosen.mkdir()
        outcome = self.pick("antiguo:" + chosen.as_uri())
        self.assertEqual((outcome["code"], outcome["out"]), (0, str(chosen)), "también si contesta por otra ruta")

    def test_sin_portal_no_se_queda_colgado(self):
        outcome = self.pick("sin-portal")
        self.assertEqual((outcome["code"], outcome["out"], outcome["asked"]), (3, "", None))


if __name__ == "__main__":
    unittest.main()
