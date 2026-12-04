"""Pruebas del instalador. Uso: python -m unittest host/test_install.py

Todo ocurre en una carpeta personal desechable: no se toca la instalación real.
La parte que escribe en el registro de Windows solo corre con
OFFLOADER_TEST_REGISTRY=1, que es como la lanza la integración continua.
"""

import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import install as installer  # noqa: E402
import offloader_host as host  # noqa: E402

WINDOWS = os.name == "nt"
FIREFOX_CALLER = ["manifiesto.json", "offloader@offloader.local"]
CHROMIUM_CALLER = ["chrome-extension://okcdcncjnldkeeendajakbbhladbbghg/"]


def frame(payload) -> bytes:
    body = json.dumps(payload).encode()
    return struct.pack("=I", len(body)) + body


def unframe(data: bytes):
    if len(data) < 4:
        return None
    (length,) = struct.unpack("=I", data[:4])
    return json.loads(data[4 : 4 + length])


def as_platform(name):
    return mock.patch.multiple(host, IS_WINDOWS=name == "win", IS_MAC=name == "mac")


class Sandbox(unittest.TestCase):
    """Una carpeta personal falsa y el entorno que hace que el instalador se la crea."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name).resolve()
        self.env = dict(os.environ)
        self.env.update(
            HOME=str(self.home),
            USERPROFILE=str(self.home),
            XDG_CONFIG_HOME=str(self.home / ".config"),
            XDG_DATA_HOME=str(self.home / ".local" / "share"),
            APPDATA=str(self.home / "AppData" / "Roaming"),
            LOCALAPPDATA=str(self.home / "AppData" / "Local"),
            OFFLOADER_TMP=str(self.home / "privado"),
        )
        self.env.pop("XDG_RUNTIME_DIR", None)
        self.dest = self.home / "app"
        self.firefox = self.home / "registro-firefox"
        self.chromium = self.home / "registro-chromium"

    def tearDown(self):
        self._tmp.cleanup()

    def run_installer(self, *args):
        return subprocess.run(
            [sys.executable, str(HERE / "install.py"), *args],
            env=self.env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            check=False,
        )

    def install_custom(self, *extra):
        result = self.run_installer(
            "--dest", str(self.dest), "--firefox-dir", str(self.firefox), "--chromium-dir", str(self.chromium), *extra
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def config_file(self) -> Path:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return host.config_path()

    def ask(self, launcher: Path, caller, payload=None):
        process = subprocess.Popen([str(launcher), *caller], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env)
        out, _ = process.communicate(frame(payload or {"type": "ping"}), timeout=120)
        return process.returncode, unframe(out)


class Install(Sandbox):
    def test_copia_el_ayudante_y_escribe_lanzador_registros_y_configuracion(self):
        result = self.install_custom()
        launcher = self.dest / installer.launcher_name()
        self.assertTrue((self.dest / "offloader_host.py").is_file())
        self.assertTrue(launcher.is_file())
        if not WINDOWS:
            self.assertTrue(os.access(launcher, os.X_OK))

        firefox = json.loads((self.firefox / "com.offloader.host.json").read_text(encoding="utf-8"))
        chromium = json.loads((self.chromium / "com.offloader.host.json").read_text(encoding="utf-8"))
        for manifest in (firefox, chromium):
            self.assertEqual(manifest["name"], "com.offloader.host")
            self.assertEqual(manifest["type"], "stdio")
            self.assertEqual(Path(manifest["path"]), launcher)
            self.assertTrue(Path(manifest["path"]).is_absolute())
        self.assertEqual(firefox["allowed_extensions"], ["offloader@offloader.local"])
        self.assertNotIn("allowed_origins", firefox)
        self.assertEqual(chromium["allowed_origins"], CHROMIUM_CALLER)
        self.assertNotIn("allowed_extensions", chromium)

        config = json.loads(self.config_file().read_text(encoding="utf-8"))
        self.assertTrue(Path(config["outDir"]).is_absolute())
        self.assertEqual(Path(config["outDir"]).name, "Offloader")
        self.assertIn("Ayudante de Offloader " + host.VERSION, result.stdout)

    def test_el_lanzador_responde_a_offloader_y_a_nadie_mas(self):
        self.install_custom()
        launcher = self.dest / installer.launcher_name()
        for caller in (CHROMIUM_CALLER, FIREFOX_CALLER):
            code, pong = self.ask(launcher, caller)
            self.assertEqual(code, 0, caller)
            self.assertEqual((pong["type"], pong["version"]), ("pong", host.VERSION))
            self.assertEqual(pong["platform"], host.platform_name())
        code, answer = self.ask(launcher, ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"])
        self.assertEqual((code, answer), (2, None))

    def test_funciona_desde_una_carpeta_con_espacios_y_tildes(self):
        self.dest = self.home / "Mi carpeta ñ (1)" / "app"
        self.install_custom()
        code, pong = self.ask(self.dest / installer.launcher_name(), CHROMIUM_CALLER)
        self.assertEqual((code, pong and pong["type"]), (0, "pong"))

    def test_no_pisa_una_configuracion_que_ya_existe(self):
        config = self.config_file()
        config.parent.mkdir(parents=True)
        mine = {"outDir": str(self.home / "Mis clases"), "sandbox": False}
        config.write_text(json.dumps(mine), encoding="utf-8")
        result = self.install_custom()
        self.assertEqual(json.loads(config.read_text(encoding="utf-8")), mine)
        self.assertIn("ya existía", result.stdout)
        _code, pong = self.ask(self.dest / installer.launcher_name(), CHROMIUM_CALLER)
        self.assertEqual(Path(pong["outDir"]), self.home / "Mis clases")

    def test_con_link_no_copia_y_apunta_a_esta_carpeta(self):
        self.install_custom("--link")
        self.assertFalse((self.dest / "offloader_host.py").exists())
        launcher = (self.dest / installer.launcher_name()).read_text(encoding="utf-8")
        self.assertIn(str(HERE / "offloader_host.py"), launcher)

    def test_desinstalar_quita_lo_instalado_y_deja_la_configuracion(self):
        self.install_custom()
        result = self.run_installer(
            "--uninstall", "--dest", str(self.dest), "--firefox-dir", str(self.firefox), "--chromium-dir", str(self.chromium)
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.firefox / "com.offloader.host.json").exists())
        self.assertFalse((self.chromium / "com.offloader.host.json").exists())
        self.assertFalse(self.dest.exists(), "la carpeta del ayudante queda vacía y se retira")
        self.assertTrue(self.config_file().is_file())
        again = self.run_installer(
            "--uninstall", "--dest", str(self.dest), "--firefox-dir", str(self.firefox), "--chromium-dir", str(self.chromium)
        )
        self.assertIn("no estaba registrado", again.stdout)

    def test_lista_los_navegadores(self):
        result = self.run_installer("--list")
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ("firefox", "librewolf", "chrome", "chromium", "brave", "edge", "vivaldi"):
            self.assertIn(name, result.stdout)

    @unittest.skipIf(WINDOWS, "en Windows el registro va por claves, no por carpetas")
    def test_sin_opciones_registra_en_los_navegadores_que_encuentra(self):
        (self.home / ".config" / "chromium").mkdir(parents=True)
        (self.home / ".config" / "BraveSoftware" / "Brave-Browser").mkdir(parents=True)
        (self.home / ".librewolf").mkdir()
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        with mock.patch.dict(os.environ, self.env, clear=True):
            where = {browser["id"]: installer.manifest_dir(browser) / "com.offloader.host.json" for browser in installer.BROWSERS}
            launcher = installer.data_dir() / installer.launcher_name()
        if not host.IS_MAC:  # en macOS las señales son otras carpetas
            for name in ("chromium", "brave", "librewolf"):
                self.assertTrue(where[name].is_file(), name)
            self.assertFalse(where["edge"].exists(), "un navegador que no está no se registra")
            self.assertFalse(where["vivaldi"].exists())
            self.assertEqual(json.loads(where["brave"].read_text())["allowed_origins"], CHROMIUM_CALLER)
            self.assertEqual(json.loads(where["librewolf"].read_text())["allowed_extensions"], ["offloader@offloader.local"])
        self.assertTrue(launcher.is_file())
        # La carpeta del código no se toca: el perfil de desarrollo es solo para --link.
        self.assertNotIn("Perfil de desarrollo", result.stdout)

        everywhere = self.run_installer("--all")
        self.assertEqual(everywhere.returncode, 0, everywhere.stderr)
        self.assertTrue(all(path.is_file() for path in where.values()), everywhere.stdout)

        removed = self.run_installer("--uninstall")
        self.assertEqual(removed.returncode, 0, removed.stderr)
        self.assertFalse(any(path.exists() for path in where.values()), removed.stdout)
        self.assertFalse(launcher.exists())

    @unittest.skipIf(WINDOWS, "en Windows el registro va por claves, no por carpetas")
    def test_se_puede_elegir_un_solo_navegador(self):
        result = self.run_installer("--browser", "vivaldi")
        self.assertEqual(result.returncode, 0, result.stderr)
        with mock.patch.dict(os.environ, self.env, clear=True):
            where = {browser["id"]: installer.manifest_dir(browser) / "com.offloader.host.json" for browser in installer.BROWSERS}
        self.assertEqual([name for name, path in where.items() if path.exists()], ["vivaldi"])

    @unittest.skipUnless(WINDOWS and os.environ.get("OFFLOADER_TEST_REGISTRY") == "1", "escribe en el registro del usuario")
    def test_en_windows_apunta_las_claves_del_registro_y_las_quita(self):
        result = self.run_installer("--dest", str(self.dest))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        expected = {
            r"Software\Mozilla\NativeMessagingHosts": "firefox",
            r"Software\Google\Chrome\NativeMessagingHosts": "chromium",
            r"Software\Chromium\NativeMessagingHosts": "chromium",
            r"Software\Microsoft\Edge\NativeMessagingHosts": "chromium",
        }
        for key, family in expected.items():
            value = installer.registry_get(key)
            self.assertEqual(value, str(self.dest / f"com.offloader.host.{family}.json"), key)
            manifest = json.loads(Path(value).read_text(encoding="utf-8"))
            self.assertEqual(Path(manifest["path"]), self.dest / "offloader-host.bat")
            self.assertIn("allowed_extensions" if family == "firefox" else "allowed_origins", manifest)
        code, pong = self.ask(self.dest / "offloader-host.bat", [*CHROMIUM_CALLER, "--parent-window=0"])
        self.assertEqual((code, pong and pong["type"]), (0, "pong"))

        removed = self.run_installer("--uninstall", "--dest", str(self.dest))
        self.assertEqual(removed.returncode, 0, removed.stdout + removed.stderr)
        for key in expected:
            self.assertIsNone(installer.registry_get(key), key)
        self.assertFalse(self.dest.exists())


class Pieces(unittest.TestCase):
    """Lo que se puede comprobar sin instalar nada, para los tres sistemas."""

    def test_el_registro_de_cada_familia(self):
        firefox = installer.manifest("firefox", Path("/x/offloader-host"))
        chromium = installer.manifest("chromium", Path("/x/offloader-host"))
        self.assertEqual(firefox["allowed_extensions"], ["offloader@offloader.local"])
        self.assertEqual(chromium["allowed_origins"], CHROMIUM_CALLER)
        self.assertEqual(firefox["name"], chromium["name"])

    def test_lanzador_posix_con_rutas_dificiles(self):
        with as_platform("linux"):
            # PurePosixPath: la ruta es de Linux aunque la prueba corra en Windows.
            text = installer.launcher_text("/opt/mi python/bin/python3", PurePosixPath("/home/ana o'neil/$HOME/offloader_host.py"))
        lines = text.splitlines()
        self.assertEqual(lines[0], "#!/bin/sh")
        self.assertEqual(
            lines[-1],
            "exec '/opt/mi python/bin/python3' -I '/home/ana o'\"'\"'neil/$HOME/offloader_host.py' \"$@\"",
        )

    def test_lanzador_de_windows(self):
        with as_platform("win"):
            text = installer.launcher_text(r"C:\Program Files\Python313\python.exe", Path(r"C:\Users\Ana 100%\Offloader\offloader_host.py"))
            self.assertEqual(installer.launcher_name(), "offloader-host.bat")
        self.assertEqual(
            text,
            '@echo off\r\n"C:\\Program Files\\Python313\\python.exe" -I "C:\\Users\\Ana 100%%\\Offloader\\offloader_host.py" %*\r\n',
        )

    def test_lanzador_de_windows_con_tildes_en_la_carpeta_del_usuario(self):
        # cmd.exe no lee los .bat en UTF-8: una ruta con tilde escrita tal cual llegaría rota.
        entorno = {
            "USERPROFILE": r"C:\Users\José Núñez",
            "LOCALAPPDATA": r"C:\Users\José Núñez\AppData\Local",
            "APPDATA": r"C:\Users\José Núñez\AppData\Roaming",
            "ProgramFiles": r"C:\Program Files",
        }
        python = r"C:\Users\José Núñez\AppData\Local\Programs\Python\Python313\python.exe"
        helper = Path(r"C:\Users\José Núñez\AppData\Local\Offloader\offloader_host.py")
        with as_platform("win"), mock.patch.dict(os.environ, entorno):
            # Lo normal: el ayudante junto al lanzador, y Python en la carpeta del usuario.
            normal = installer.launcher_text(python, helper, beside=True)
            # Con --link el ayudante está en otra carpeta.
            linked = installer.launcher_text(python, Path(r"C:\Users\José Núñez\Código 100%\host\offloader_host.py"))
            # Una ruta que ninguna variable cubre: no queda otra que escribirla y pedir UTF-8.
            odd = installer.launcher_text(r"D:\Programación\python.exe", helper, beside=True)
            self.assertEqual(installer.bat_path(r"C:\Tools\py%thon.exe"), r'"C:\Tools\py%%thon.exe"')

        self.assertEqual(
            normal,
            '@echo off\r\n"%LOCALAPPDATA%\\Programs\\Python\\Python313\\python.exe" -I "%~dp0offloader_host.py" %*\r\n',
        )
        self.assertTrue(normal.isascii(), "sin letras fuera de ASCII no importa cómo lea cmd el archivo")
        # La variable más concreta que deja el resto en ASCII no existe aquí: se escribe y se avisa a cmd.
        self.assertIn("chcp 65001 >nul 2>nul\r\n", linked)
        self.assertIn('"%LOCALAPPDATA%\\Programs\\Python\\Python313\\python.exe" -I "C:\\Users\\José Núñez\\Código 100%%\\host\\offloader_host.py" %*', linked)
        self.assertEqual(
            odd,
            '@echo off\r\nchcp 65001 >nul 2>nul\r\n"D:\\Programación\\python.exe" -I "%~dp0offloader_host.py" %*\r\n',
        )

    def test_carpetas_de_cada_navegador_en_linux_y_macos(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = {"HOME": tmp, "USERPROFILE": tmp}
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(Path, "home", return_value=home):
                with as_platform("linux"):
                    linux = {b["id"]: installer.manifest_dir(b).relative_to(home).as_posix() for b in installer.BROWSERS}
                    self.assertEqual(installer.data_dir(), home / ".local" / "share" / "offloader")
                with as_platform("mac"):
                    mac = {b["id"]: installer.manifest_dir(b).relative_to(home).as_posix() for b in installer.BROWSERS}
                    self.assertEqual(installer.data_dir(), home / "Library" / "Application Support" / "Offloader")
                with as_platform("win"):
                    self.assertEqual(installer.data_dir(), home / "AppData" / "Local" / "Offloader")
        self.assertEqual(linux, {
            "firefox": ".mozilla/native-messaging-hosts",
            "librewolf": ".librewolf/native-messaging-hosts",
            "chrome": ".config/google-chrome/NativeMessagingHosts",
            "chromium": ".config/chromium/NativeMessagingHosts",
            "brave": ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
            "edge": ".config/microsoft-edge/NativeMessagingHosts",
            "vivaldi": ".config/vivaldi/NativeMessagingHosts",
        })
        support = "Library/Application Support/"
        self.assertEqual(mac, {
            "firefox": support + "Mozilla/NativeMessagingHosts",
            "librewolf": support + "LibreWolf/NativeMessagingHosts",
            "chrome": support + "Google/Chrome/NativeMessagingHosts",
            "chromium": support + "Chromium/NativeMessagingHosts",
            "brave": support + "BraveSoftware/Brave-Browser/NativeMessagingHosts",
            "edge": support + "Microsoft Edge/NativeMessagingHosts",
            "vivaldi": support + "Vivaldi/NativeMessagingHosts",
        })

    def test_claves_del_registro_de_windows(self):
        keys = {browser["id"]: browser["win"] for browser in installer.BROWSERS}
        self.assertEqual(keys["firefox"], [r"Software\Mozilla\NativeMessagingHosts"])
        self.assertEqual(keys["edge"], [r"Software\Microsoft\Edge\NativeMessagingHosts"])
        # Brave y Vivaldi leen la clave de Chrome.
        self.assertIn(r"Software\Google\Chrome\NativeMessagingHosts", keys["brave"])
        self.assertIn(r"Software\Google\Chrome\NativeMessagingHosts", keys["vivaldi"])
        for browser in installer.BROWSERS:
            self.assertIn(browser["family"], ("firefox", "chromium"))
            self.assertTrue(all(key.endswith("NativeMessagingHosts") for key in browser["win"]))

    def test_que_instalar_cuando_falta_algo(self):
        with as_platform("mac"):
            self.assertEqual(installer.install_command(["yt-dlp", "ffmpeg"]), "brew install yt-dlp ffmpeg")
        with as_platform("win"):
            self.assertEqual(
                installer.install_command(["yt-dlp", "ffmpeg"]),
                "winget install yt-dlp.yt-dlp ; winget install Gyan.FFmpeg",
            )
        with as_platform("linux"), mock.patch.object(installer.shutil, "which", side_effect=lambda name: "/usr/bin/apt" if name == "apt" else None):
            self.assertEqual(installer.install_command(["ffmpeg"]), "sudo apt install ffmpeg")

    def test_reconoce_el_python_de_microsoft_store(self):
        store = r"C:\Users\ana\AppData\Local\Microsoft\WindowsApps\PythonSoftwareFoundation.Python.3.13_x\python.exe"
        with as_platform("win"), mock.patch.object(sys, "executable", store):
            # En un sistema que no es Windows las rutas con \ no se trocean: se comprueba solo allí.
            self.assertEqual(installer.store_python(), WINDOWS)
        with as_platform("linux"), mock.patch.object(sys, "executable", store):
            self.assertFalse(installer.store_python())


if __name__ == "__main__":
    unittest.main()
