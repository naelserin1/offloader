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

sys.path.insert(0, str(Path(__file__).parent))

import offloader_host as host  # noqa: E402


def frame(payload) -> bytes:
    body = json.dumps(payload).encode()
    return struct.pack("=I", len(body)) + body


CONFIG = {"ytDlp": "/usr/bin/yt-dlp", "ffmpeg": "/usr/bin/ffmpeg", "outDir": Path("/destino")}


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
        self.assertEqual(command[command.index("--paths") + 1], "/destino")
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


class Failures(unittest.TestCase):
    def test_sin_descifrado_el_error_dice_que_instalar(self):
        message = host.explain_failure("ffmpeg exited with code 8", 1, needs_crypto=True)
        self.assertEqual(message, host.CRYPTO_HINT)
        self.assertIn("python-pycryptodomex", message)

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
        self.assertEqual(root.stat().st_mode & 0o777, 0o700)

    def test_limpia_lo_que_dejo_un_ayudante_muerto(self):
        root = host.private_root()
        dead = subprocess.Popen(["true"])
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
