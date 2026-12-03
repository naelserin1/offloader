# Offloader

Extensión de Firefox para descargar el vídeo que estás viendo y tenerlo sin conexión: la clase de un curso, una grabación, un vídeo público.

Es una herramienta de uso personal, para contenido al que ya tienes acceso.

- **Alt + doble clic** sobre el vídeo lo descarga con la calidad por defecto. Un aviso en la esquina muestra el progreso.
- El **icono de Offloader** abre la lista de vídeos detectados en la pestaña, con la calidad a elegir, las descargas en curso y un panel de seguridad.
- Un **interruptor** la apaga del todo: apagada no observa ninguna página ni guarda nada.

Los vídeos se guardan en `~/Videos/Offloader/`.

## Lo que no hace

- **No salta protecciones DRM.** El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se descarga.
- **No envía nada a ningún servidor.** No hay telemetría ni cuentas. Ver [Privacidad](#privacidad).
- No funciona en ventanas privadas ni en Firefox para Android.

## Requisitos

Offloader tiene dos partes: la extensión, que detecta el vídeo, y un **ayudante local**, un programa pequeño en tu equipo que hace la descarga con `yt-dlp`. Sin el ayudante la extensión detecta vídeos pero no puede descargarlos.

| Qué                  | Para qué                                                           |
| -------------------- | ------------------------------------------------------------------ |
| Linux                | El ayudante y su instalador solo están hechos para Linux           |
| Firefox 140 o más    | La extensión                                                       |
| Python 3             | El ayudante (solo usa la librería estándar)                        |
| `yt-dlp` y `ffmpeg`  | Descargar y unir vídeo y audio                                     |
| `bubblewrap`         | Recomendado: aísla `yt-dlp` y `ffmpeg` del resto de tu equipo      |
| `pycryptodomex`      | Recomendado: vídeo cifrado con AES-128, habitual en cursos         |
| `deno`, `yt-dlp-ejs` | Opcional: más calidades disponibles en YouTube                     |

En Arch:

```bash
sudo pacman -S yt-dlp ffmpeg bubblewrap python-pycryptodomex
```

## Instalación

**1. El ayudante.** Descarga este repositorio y ejecuta el instalador:

```bash
git clone https://github.com/naelserin1/offloader.git
```

```bash
offloader/host/install.sh
```

No necesita permisos de administrador. Escribe el registro del ayudante en `~/.mozilla/native-messaging-hosts/` y su configuración en `~/.config/offloader/config.json`, donde puedes cambiar la carpeta de destino. `host/uninstall.sh` quita el registro. No muevas la carpeta del repositorio después de instalar: el registro apunta a ella.

**2. La extensión.** Compílala (ver [Desarrollo](#desarrollo)) y cárgala desde `about:debugging#/runtime/this-firefox` con "Cargar complemento temporal…", eligiendo `.output/firefox-mv3/manifest.json`.

Al abrir Offloader, la pestaña **Seguridad** dice si el ayudante responde y si las descargas corren aisladas.

## Privacidad

- Offloader observa las peticiones de red de la pestaña para reconocer vídeos. Lo que ve se queda en la memoria del navegador y se borra al cerrar la pestaña o al apagar la extensión.
- Solo cuando pides una descarga, la extensión le pasa al ayudante de tu equipo la dirección del vídeo, la de la página, tres cabeceras (`Referer`, `Origin`, `User-Agent`) y las cookies del sitio que hacen falta para bajarlo. El ayudante las guarda en un archivo privado en memoria y las borra antes de dar la descarga por terminada.
- `yt-dlp` se conecta al sitio del que sale el vídeo, igual que tu navegador. A nadie más.

Firefox muestra al instalarla que la extensión maneja "actividad de navegación" y "contenido de sitios web": es esa entrega al ayudante local. La política completa está en [docs/amo/privacidad.md](docs/amo/privacidad.md).

## Desarrollo

Hace falta Node.js y npm.

```bash
npm ci
npm run dev            # abre Firefox con la extensión cargada
npm run build:firefox  # deja el build en .output/firefox-mv3/
npm run zip            # paquete para Mozilla y paquete de fuentes
npm test               # pruebas unitarias
npm run test:host      # pruebas del ayudante
```

Las instrucciones exactas para reproducir el paquete publicado están en [SOURCE_CODE_REVIEW.md](SOURCE_CODE_REVIEW.md).

## Licencia

[MIT](LICENSE).
