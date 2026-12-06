# Offloader

[![Pruebas](https://github.com/naelserin1/offloader/actions/workflows/ci.yml/badge.svg)](https://github.com/naelserin1/offloader/actions/workflows/ci.yml)

Extensión de navegador para descargar el vídeo que estás viendo, o solo su audio, y las presentaciones y documentos de la página, y tenerlo todo sin conexión: la clase de un curso con sus diapositivas y apuntes, una grabación, una película, un vídeo público.

Es una herramienta de uso personal, para contenido al que ya tienes acceso.

- **Alt + doble clic** sobre el vídeo lo descarga con lo que tengas elegido en las opciones (en un Mac, **⌥ Opción** + doble clic). Un aviso en la esquina muestra el progreso.
- El **icono de Offloader** abre la lista de vídeos detectados en la pestaña. En cada uno eliges la calidad o **solo el audio** y, si trae varias pistas, el **idioma del audio**; ves las descargas en curso y un panel de seguridad.
- La pestaña **Documentos** lista las presentaciones y documentos de la página (PDF, PowerPoint, Keynote, OpenDocument, Word, Excel): los enlazados, los que se ven en un visor incrustado y los de Google Slides, Docs y Sheets. Se bajan uno a uno o **todos de una vez**.
- **Tú eliges la carpeta**: la barra de abajo dice dónde se guarda y cuánto sitio queda, y «Cambiar» abre el diálogo de carpetas de tu sistema. Las últimas que usaste quedan a un clic.
- Puedes pedir muchas descargas seguidas: bajan **tres a la vez** y el resto espera en cola.
- Las **opciones** fijan lo que se baja por defecto: vídeo o solo audio, calidad máxima, formato (MP4 o MKV; MP3, M4A u Opus para el audio), subtítulos incrustados, idioma preferido del audio y si quieres el atajo.
- Un **interruptor** la apaga del todo: apagada no observa ninguna página ni guarda nada.

## Dónde funciona

| Navegador                               | Linux | macOS | Windows |
| --------------------------------------- | :---: | :---: | :-----: |
| Firefox, LibreWolf                      |  ✔    |  ✔    |   ✔     |
| Chrome, Brave, Edge, Vivaldi, Chromium  |  ✔    |  ✔    |   ✔     |

La extensión es la misma en todos. Lo que cambia de un sistema a otro es el **ayudante local**, el programa que hace la descarga, y es lo que se prueba en los tres sistemas con cada cambio: descargas reales contra un servidor de prueba, en Linux, macOS y Windows. En un navegador, a mano, está probada en Linux con Firefox y Chromium; si en tu combinación algo falla, [abre una incidencia](https://github.com/naelserin1/offloader/issues).

No funciona en móviles, ni en ventanas privadas.

## Lo que no hace

- **No salta protecciones DRM.** El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se descarga. Las películas y series de las plataformas de suscripción van protegidas así: Offloader no las baja.
- **No convierte documentos.** Una presentación se guarda tal como la sirve el sitio. Si el sitio solo la enseña como imágenes en su propio visor, sin archivo detrás, no hay nada que guardar.
- **No envía nada a ningún servidor.** No hay telemetría ni cuentas. Ver [Privacidad](#privacidad).

## Instalación

Offloader tiene dos partes y hacen falta las dos:

1. la **extensión**, que detecta el vídeo en la página;
2. el **ayudante local**, un programa pequeño en tu equipo que lo descarga con `yt-dlp` y `ffmpeg` (los documentos los baja él mismo).

Sin el ayudante, la extensión detecta vídeos y documentos pero no puede descargarlos, y te lo dice.

Las dos partes se actualizan por separado. Si la extensión es más nueva que tu ayudante, lo que ya hacía sigue funcionando y Offloader te dice qué falta hasta que lo actualices (por ejemplo, con el ayudante de la 0.2.0 no se pueden guardar documentos ni cambiar la carpeta desde la extensión).

### 1. La extensión

**Firefox y LibreWolf.** Instálala desde su [ficha en el catálogo de complementos de Mozilla](https://addons.mozilla.org/firefox/addon/offloader/) con "Añadir a Firefox". Queda instalada para siempre y se actualiza sola. Cada versión nueva pasa antes por la revisión de Mozilla, así que el catálogo puede ir una versión por detrás de las [publicaciones de GitHub](https://github.com/naelserin1/offloader/releases/latest).

Para probar una versión que aún no está en el catálogo, descarga `offloader-<versión>-firefox.zip` de GitHub, abre `about:debugging#/runtime/this-firefox`, pulsa "Cargar complemento temporal…" y elige el zip. Así cargada se quita al cerrar el navegador: Firefox solo deja instalar para siempre lo que Mozilla ha firmado.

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

`bubblewrap` es recomendable: con él, las descargas corren aisladas del resto de tu equipo.

Para elegir la carpeta con el diálogo del sistema, el ayudante usa el portal del escritorio (`xdg-desktop-portal` con `python-gobject`) o, si no lo hay, `zenity` o `kdialog`. Sin ninguno puedes escribir la ruta en las opciones.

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

### Dónde se guardan las descargas

| Sistema | Carpeta por defecto          | Configuración del ayudante                            |
| ------- | ---------------------------- | ----------------------------------------------------- |
| Linux   | `~/Videos/Offloader`         | `~/.config/offloader/config.json`                     |
| macOS   | `~/Movies/Offloader`         | `~/Library/Application Support/Offloader/config.json` |
| Windows | `Vídeos\Offloader`           | `%APPDATA%\Offloader\config.json`                     |

Para cambiarla hay tres formas:

- **«Cambiar»**, en la barra de abajo del popup: abre el diálogo de carpetas de tu sistema.
- **Opciones → Carpeta de destino**: el mismo diálogo, escribir la ruta a mano o volver con un clic a una de las últimas que usaste.
- A mano, editando `outDir` en el archivo de configuración.

Vale cualquier carpeta tuya o un disco externo; no valen las carpetas ocultas ni las del sistema. La carpeta elegida la guarda el ayudante en su configuración, así que sirve para todos tus navegadores. Si se abre el diálogo y cierras el popup, la carpeta que elijas se guarda igual.

## Si algo no va

- **"Falta el ayudante local"**: no está instalado para ese navegador. `host/install.sh --list` enseña cuáles ve en tu equipo y `--all` lo registra para todos. Si acabas de instalarlo, reinicia el navegador.
- **No detecta nada**: Offloader solo ve lo que el reproductor pide con la extensión ya cargada. Recarga la página.
- **Falta un documento en la lista**: Offloader ve los enlaces de la página y lo que se abre en un visor. Si el documento aparece al pulsar un botón, púlsalo y vuelve a abrir Offloader.
- **"El sitio respondió con una página web en vez del documento"**: el enlace no lleva al archivo, o la sesión ha caducado. Entra en el sitio, comprueba que tú puedes abrirlo y repite.
- **«Cambiar» no abre ninguna ventana** (Linux): falta con qué abrir el diálogo de carpetas. Escribe la ruta en Opciones → Carpeta de destino, o instala `zenity`.
- **El idioma del audio no aparece**: solo se ofrece cuando el vídeo declara varias pistas. Si no, se baja la que traiga.
- **Vídeo cifrado (AES-128) que no se descarga**: a `yt-dlp` le falta el módulo `pycryptodomex`. El popup dice cómo instalarlo en tu sistema.
- **YouTube ofrece pocas calidades**: `yt-dlp` necesita un motor de JavaScript como `deno`. El popup lo avisa.
- **Linux, `yt-dlp` instalado en tu carpeta personal**: con `pipx` o como ejecutable suelto en `~/.local/bin` funciona. Con otros métodos (`pip --user`, gestores de versiones) el aislamiento no puede usarlo y Offloader te lo dice: instálalo con `pipx` o para todo el sistema.
- **Navegadores en Flatpak o Snap**: no están probados y puede que no vean el ayudante, porque corren en su propio entorno aislado.
- **LibreWolf en Linux**: el ayudante se registra en `~/.librewolf/native-messaging-hosts`. Si LibreWolf no lo ve, abre una incidencia.

## Seguridad

- En **Linux**, todo lo que lee contenido de Internet (`yt-dlp`, `ffmpeg` y la descarga de documentos) corre dentro de `bubblewrap`: ve el sistema en solo lectura, no ve tu carpeta personal y solo puede escribir en una zona de trabajo dentro de la carpeta de destino. Lo que ya tenías en esa carpeta no lo puede tocar; el archivo terminado lo coloca el ayudante, sin pisar ninguno.
- En **macOS y Windows** no existe ese aislamiento: corren como cualquier otro programa tuyo. El panel de Seguridad lo indica.
- Un documento solo se guarda si es lo que dice ser: se comprueba cómo empieza el archivo. Una página web disfrazada de PDF se rechaza.
- Offloader **no pide ningún documento por su cuenta**: los lista por su dirección y solo los descarga cuando tú lo pides.
- La carpeta de destino solo la cambias tú, desde las páginas de la propia extensión. Ninguna web puede cambiarla ni hacer que se guarde nada fuera de ella.
- El ayudante solo acepta órdenes de la extensión Offloader, valida todo lo que recibe y nunca ejecuta nada a través de una shell.

## Privacidad

- Offloader observa las peticiones de red de la pestaña y lee sus enlaces para reconocer vídeos y documentos. Lo que ve se queda en la memoria del navegador y se borra al cerrar la pestaña o al apagar la extensión.
- Solo cuando pides una descarga, la extensión le pasa al ayudante de tu equipo la dirección del vídeo o del documento, la de la página, tres cabeceras (`Referer`, `Origin`, `User-Agent`), las cookies del sitio que hacen falta para bajarlo, el nombre para el archivo y lo que has elegido (calidad, formato, idiomas). El ayudante guarda las cookies en un archivo privado y las borra antes de dar la descarga por terminada.
- La carpeta de destino es cosa tuya y del ayudante: la extensión le pasa la ruta que elijas y él le dice dónde guarda, cuánto sitio queda y las últimas carpetas que usaste, para enseñártelo. Nada de eso sale de tu equipo.
- El ayudante se conecta al sitio del que sale el vídeo o el documento, igual que tu navegador. A nadie más.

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
