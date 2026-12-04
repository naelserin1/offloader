"""Pruebas del ayudante. Uso: python -m unittest host/test_host.py"""

import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import offloader_host as host  # noqa: E402


def frame(payload) -> bytes:
    body = json.dumps(payload).encode()
    return struct.pack("=I", len(body)) + body


CONFIG = {"ytDlp": "/usr/bin/yt-dlp", "ffmpeg": "/usr/bin/ffmpeg", "outDir": Path("/destino")}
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


class Leftovers(unittest.TestCase):
    def test_cancelada_borra_todo_lo_suyo_y_nada_mas(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            for name in ("Clase.f137.mp4", "Clase.mp4.part", "Clase.mp4.ytdl", "Clase (2).mp4", "Clase2.mp4", "Otra.mp4.part"):
                (out / name).touch()
            self.assertEqual(host.cleanup_leftovers(out, "Clase", everything=True), 3)
            self.assertEqual(sorted(p.name for p in out.iterdir()), ["Clase (2).mp4", "Clase2.mp4", "Otra.mp4.part"])

    def test_fallida_solo_borra_los_trozos(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            for name in ("Clase [1].mp4", "Clase [1].mp4.part", "Clase [1].f1.mp4.part-Frag3", "Clase [1].mp4.ytdl"):
                (out / name).touch()
            self.assertEqual(host.cleanup_leftovers(out, "Clase [1]", everything=False), 3)
            self.assertEqual([p.name for p in out.iterdir()], ["Clase [1].mp4"])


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
        instance = host.Host.__new__(host.Host)
        instance.config = {"outDir": out}
        with as_platform("linux"), mock.patch.object(host, "which", return_value="/usr/bin/xdg-open"), \
                mock.patch.object(host.subprocess, "Popen") as popen:
            instance.reveal(str(self.home / "secreto.txt"))
            instance.reveal(str(out / ".." / "secreto.txt"))
            instance.reveal(None)
            popen.assert_not_called()
            instance.reveal(str(out / "clase.mp4"))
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
        instance.config = {"ytDlp": None, "ffmpeg": None, "sandboxed": False, "jsRuntime": None, "outDir": self.home}
        instance._probe = {"version": "2026.11.23", "crypto": True}
        with as_platform("win"):
            status = instance.status()
        self.assertEqual(status["platform"], "win")
        self.assertEqual(status["features"], ["audio", "container", "subtitles"])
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


if __name__ == "__main__":
    unittest.main()
