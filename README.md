# Offloader

[![Pruebas](https://github.com/naelserin1/offloader/actions/workflows/ci.yml/badge.svg)](https://github.com/naelserin1/offloader/actions/workflows/ci.yml)

Extensión de navegador para descargar el vídeo que estás viendo, o solo su audio, y tenerlo sin conexión: la clase de un curso, una grabación, un vídeo público.

Es una herramienta de uso personal, para contenido al que ya tienes acceso.

- **Alt + doble clic** sobre el vídeo lo descarga con lo que tengas elegido en las opciones (en un Mac, **⌥ Opción** + doble clic). Un aviso en la esquina muestra el progreso.
- El **icono de Offloader** abre la lista de vídeos detectados en la pestaña. En cada uno eliges la calidad o **solo el audio**, y ves las descargas en curso y un panel de seguridad.
- Las **opciones** fijan lo que se baja por defecto: vídeo o solo audio, calidad máxima, formato (MP4 o MKV; MP3, M4A u Opus para el audio), subtítulos incrustados y si quieres el atajo.
- Un **interruptor** la apaga del todo: apagada no observa ninguna página ni guarda nada.

## Dónde funciona

| Navegador                               | Linux | macOS | Windows |
| --------------------------------------- | :---: | :---: | :-----: |
| Firefox, LibreWolf                      |  ✔    |  ✔    |   ✔     |
| Chrome, Brave, Edge, Vivaldi, Chromium  |  ✔    |  ✔    |   ✔     |

La extensión es la misma en todos. Lo que cambia de un sistema a otro es el **ayudante local**, el programa que hace la descarga, y es lo que se prueba en los tres sistemas con cada cambio: descargas reales contra un servidor de prueba, en Linux, macOS y Windows. En un navegador, a mano, está probada en Linux con Firefox y Chromium; si en tu combinación algo falla, [abre una incidencia](https://github.com/naelserin1/offloader/issues).

No funciona en móviles, ni en ventanas privadas.

## Lo que no hace

- **No salta protecciones DRM.** El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se descarga.
- **No envía nada a ningún servidor.** No hay telemetría ni cuentas. Ver [Privacidad](#privacidad).

## Instalación

Offloader tiene dos partes y hacen falta las dos:

1. la **extensión**, que detecta el vídeo en la página;
2. el **ayudante local**, un programa pequeño en tu equipo que lo descarga con `yt-dlp` y `ffmpeg`.

Sin el ayudante, la extensión detecta vídeos pero no puede descargarlos, y te lo dice.

### 1. La extensión

**Firefox y LibreWolf.** La ficha en el catálogo de complementos de Mozilla está en revisión. Mientras tanto, descarga `offloader-<versión>-firefox.zip` de la [última versión](https://github.com/naelserin1/offloader/releases/latest), abre `about:debugging#/runtime/this-firefox`, pulsa "Cargar complemento temporal…" y elige el zip. Se quita al cerrar el navegador.

**Chrome, Brave, Edge, Vivaldi y Chromium.** Descarga `offloader-<versión>-chrome.zip` de la [última versión](https://github.com/naelserin1/offloader/releases/latest) y descomprímelo en una carpeta que no vayas a borrar. Abre `chrome://extensions`, activa el **modo de desarrollador** y pulsa "Cargar descomprimida" eligiendo esa carpeta. El navegador recordará de vez en cuando que tienes una extensión cargada a mano; es lo esperado mientras no esté en su tienda.

### 2. El ayudante local

Necesita **Python 3.9 o posterior**, **`yt-dlp`** y **`ffmpeg`**. Instálalos según tu sistema:

**Linux**

```bash
# Arch y derivadas
sudo pacman -S yt-dlp ffmpeg bubblewrap python-pycryptodomex
```

```bash
# Debian, Ubuntu y derivadas (el yt-dlp de sus repositorios suele ir atrasado: mejor con pipx)
sudo apt install ffmpeg bubblewrap pipx && pipx install "yt-dlp[default]"
```

`bubblewrap` es recomendable: con él, `yt-dlp` y `ffmpeg` corren aislados del resto de tu equipo.

**macOS**, con [Homebrew](https://brew.sh):

```bash
brew install yt-dlp ffmpeg
```

**Windows**, en una terminal:

```bash
winget install yt-dlp.yt-dlp Gyan.FFmpeg
```

Y Python desde [python.org](https://www.python.org/downloads/). El de Microsoft Store no sirve para esto; el instalador te avisa si es el que tienes.

Después descarga `offloader-helper-<versión>.zip` de la [última versión](https://github.com/naelserin1/offloader/releases/latest), descomprímelo y ejecuta el instalador:

- **Linux y macOS**: abre una terminal en la carpeta descomprimida y ejecuta `host/install.sh`
- **Windows**: doble clic en `host\install.bat`

Por último, vuelve a abrir Offloader en el navegador. Si sigue diciendo que falta el ayudante, reinicia el navegador.

El instalador no pide permisos de administrador. Copia el ayudante a tu carpeta de usuario, lo registra en los navegadores que encuentra, te dice qué ha encontrado (`yt-dlp`, `ffmpeg`, descifrado, aislamiento) y qué falta. Después puedes borrar la carpeta descargada. Algunas opciones:

```bash
host/install.sh --list             # qué navegadores conoce y cuáles ve en tu equipo
```

```bash
host/install.sh --all              # registrarlo para todos, también los que no ha detectado
```

```bash
host/install.sh --browser brave    # solo para uno
```

Para **actualizarlo**, descarga la versión nueva y vuelve a ejecutar el instalador. Para **quitarlo**, `host/uninstall.sh` (o `host\uninstall.bat`); no borra tus vídeos ni tu configuración.

Al abrir Offloader, la pestaña **Seguridad** y la página de **Opciones** dicen si el ayudante responde y cómo está.

### Dónde se guardan los vídeos

| Sistema | Carpeta por defecto          | Configuración del ayudante                            |
| ------- | ---------------------------- | ----------------------------------------------------- |
| Linux   | `~/Videos/Offloader`         | `~/.config/offloader/config.json`                     |
| macOS   | `~/Movies/Offloader`         | `~/Library/Application Support/Offloader/config.json` |
| Windows | `Vídeos\Offloader`           | `%APPDATA%\Offloader\config.json`                     |

La carpeta la decide el ayudante, no la extensión: para cambiarla, edita `outDir` en ese archivo.

## Si algo no va

- **"Falta el ayudante local"**: no está instalado para ese navegador. `host/install.sh --list` enseña cuáles ve en tu equipo y `--all` lo registra para todos. Si acabas de instalarlo, reinicia el navegador.
- **No detecta nada**: Offloader solo ve lo que el reproductor pide con la extensión ya cargada. Recarga la página.
- **Vídeo cifrado (AES-128) que no se descarga**: a `yt-dlp` le falta el módulo `pycryptodomex`. El popup dice cómo instalarlo en tu sistema.
- **YouTube ofrece pocas calidades**: `yt-dlp` necesita un motor de JavaScript como `deno`. El popup lo avisa.
- **Linux, `yt-dlp` instalado en tu carpeta personal**: con `pipx` o como ejecutable suelto en `~/.local/bin` funciona. Con otros métodos (`pip --user`, gestores de versiones) el aislamiento no puede usarlo y Offloader te lo dice: instálalo con `pipx` o para todo el sistema.
- **Navegadores en Flatpak o Snap**: no están probados y puede que no vean el ayudante, porque corren en su propio entorno aislado.
- **LibreWolf en Linux**: el ayudante se registra en `~/.librewolf/native-messaging-hosts`. Si LibreWolf no lo ve, abre una incidencia.

## Seguridad

- En **Linux**, `yt-dlp` y `ffmpeg` corren dentro de `bubblewrap`: ven el sistema en solo lectura, no ven tu carpeta personal y solo pueden escribir en la carpeta de destino.
- En **macOS y Windows** no existe ese aislamiento: corren como cualquier otro programa tuyo. El panel de Seguridad lo indica.
- El ayudante solo acepta órdenes de la extensión Offloader, valida todo lo que recibe y nunca ejecuta nada a través de una shell.

## Privacidad

- Offloader observa las peticiones de red de la pestaña para reconocer vídeos. Lo que ve se queda en la memoria del navegador y se borra al cerrar la pestaña o al apagar la extensión.
- Solo cuando pides una descarga, la extensión le pasa al ayudante de tu equipo la dirección del vídeo, la de la página, tres cabeceras (`Referer`, `Origin`, `User-Agent`), las cookies del sitio que hacen falta para bajarlo y lo que has elegido (calidad, formato, idiomas de subtítulos). El ayudante guarda las cookies en un archivo privado y las borra antes de dar la descarga por terminada.
- `yt-dlp` se conecta al sitio del que sale el vídeo, igual que tu navegador. A nadie más.

Firefox muestra al instalarla que la extensión maneja "actividad de navegación" y "contenido de sitios web": es esa entrega al ayudante local. La política completa está en [docs/amo/privacidad.md](docs/amo/privacidad.md).

## Desarrollo

Hace falta Node.js y npm.

```bash
npm ci
npm run dev            # abre Firefox con la extensión cargada
npm run dev:chromium   # lo mismo en Chromium
npm run build          # deja los builds en .output/firefox-mv3/ y .output/chrome-mv3/
npm test               # pruebas unitarias
npm run test:host      # pruebas del ayudante y de su instalador, con descargas reales
npm run test:integration   # extensión + ayudante en Firefox y Chromium, sin ventana
npm run zip            # paquete de Firefox y paquete de fuentes para Mozilla
npm run zip:chromium   # paquete para los navegadores basados en Chromium
npm run zip:helper     # paquete del ayudante local
```

Para desarrollar con el ayudante apuntando a esta carpeta, sin copiarlo: `host/install.sh --link`.

Las instrucciones exactas para reproducir el paquete publicado en el catálogo de Mozilla están en [SOURCE_CODE_REVIEW.md](SOURCE_CODE_REVIEW.md).

## Licencia

[MIT](LICENSE). Respeta las condiciones de los sitios que usas y los derechos de autor de lo que descargas.
