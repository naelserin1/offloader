# Enviar Offloader a addons.mozilla.org

Qué subir y qué poner en cada campo del formulario. Los requisitos se comprobaron en la documentación de Mozilla el 3 de diciembre de 2026; si ha pasado tiempo, repásalos en <https://extensionworkshop.com/documentation/publish/>.

## Antes de enviar

- El repositorio <https://github.com/naelserin1/offloader> tiene que estar subido y ser público: de ahí descarga el ayudante quien instale la extensión desde el catálogo. Sin él no puede descargar nada.
- Falta un dato que solo puede poner quien publica, marcado abajo como `<CORREO DE SOPORTE>`: se muestra en la ficha.

## Generar los paquetes

```bash
npm run compile && npm test && npm run test:host && npm run test:integration
```

```bash
npm run zip
```

```bash
npx web-ext lint -s .output/firefox-mv3 --no-config-discovery
```

Quedan en `.output/`:

- `offloader-<versión>-firefox.zip`: la extensión.
- `offloader-<versión>-sources.zip`: las fuentes. Mozilla las pide porque el código pasa por un empaquetador.

El validador debe dar 0 errores. Un aviso es esperable: `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`, porque la extensión no es para Android.

Antes de subir las fuentes, mira qué llevan. No debe aparecer `key.pem`, ni carpetas de perfil, ni `node_modules`:

```bash
unzip -Z1 .output/offloader-*-sources.zip
```

Para subir una versión nueva, sube antes el número en `package.json`: Mozilla no acepta dos veces el mismo.

## Pasos en addons.mozilla.org

1. Entra en <https://addons.mozilla.org/developers/> con una cuenta de Mozilla y acepta el acuerdo de distribución.
2. "Submit a New Add-on" → **"On this site"**. Esa es la opción que lo publica en el catálogo.
3. Sube `offloader-<versión>-firefox.zip` y espera al validador.
4. Compatibilidad: marca **solo Firefox**. Deja Firefox para Android sin marcar.
5. "¿Necesitas enviar el código fuente?" → **Sí**. Sube `offloader-<versión>-sources.zip`.
6. Rellena la ficha con lo de abajo y envía.

La firma y la publicación pueden tardar desde minutos hasta varios días si hay revisión manual. El identificador `offloader@offloader.local` queda ligado a tu cuenta para siempre: no lo cambies después.

## La ficha

**Name**

```
Offloader
```

**Summary** (el formulario limita la longitud; estos rondan los 200 caracteres)

Español:

```
Descarga el vídeo que estás viendo para tenerlo sin conexión. Alt + doble clic sobre el vídeo y listo. Necesita un ayudante local en Linux con yt-dlp. No salta protecciones DRM y no envía nada a ningún servidor.
```

Inglés:

```
Download the video you are watching to keep it offline. Alt + double-click the video and it is done. Requires a local helper on Linux with yt-dlp. Does not bypass DRM and sends nothing to any server.
```

**Description**

Español:

```
Offloader guarda el vídeo que estás viendo para que puedas verlo sin conexión: la clase de un curso, una grabación, un vídeo público. Es una herramienta de uso personal, para contenido al que ya tienes acceso.

CÓMO SE USA
• Alt + doble clic sobre el vídeo: lo descarga con la calidad por defecto. Un aviso en la esquina muestra el progreso.
• El icono de Offloader abre la lista de vídeos detectados en la pestaña, con la calidad a elegir, las descargas en curso y un panel de seguridad.
• Un interruptor la apaga del todo: apagada no observa ninguna página ni guarda nada.

NECESITA UN AYUDANTE LOCAL (SOLO LINUX)
La extensión detecta el vídeo; la descarga la hace un programa pequeño que instalas en tu equipo y que usa yt-dlp y ffmpeg. Sin él, Offloader detecta vídeos pero no puede descargarlos. Instrucciones: https://github.com/naelserin1/offloader

QUÉ DESCARGA
• Vídeo en HLS y DASH, incluido HLS con cifrado AES-128 estándar.
• Archivos de vídeo directos.
• Reproductores incrustados y páginas de plataformas que yt-dlp sabe leer.

QUÉ NO HACE
• No salta protecciones DRM. El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se descarga.
• No envía nada a ningún servidor: no hay cuentas, telemetría ni publicidad.
• No funciona en ventanas privadas ni en Firefox para Android.

QUÉ DATOS MANEJA
Solo cuando pides una descarga, la extensión le pasa al ayudante de tu equipo la dirección del vídeo y de la página, tres cabeceras de la petición y las cookies del sitio que hacen falta para bajarlo. Esos datos no salen de tu equipo y las cookies se borran al terminar. Por eso Firefox indica al instalarla que maneja "actividad de navegación" y "contenido de sitios web".

PERMISOS
• Acceder a los datos de todos los sitios: para reconocer el vídeo en la página que estés viendo, sea cual sea.
• Intercambiar mensajes con otros programas: para hablar con el ayudante local.

Respeta las condiciones de los sitios que usas y los derechos de autor del contenido que descargas.
```

Inglés:

```
Offloader saves the video you are watching so you can view it offline: a course lesson, a recording, a public video. It is a personal-use tool for content you already have access to. The interface is in Spanish.

HOW TO USE IT
• Alt + double-click the video: it downloads with the default quality. A notice in the corner shows the progress.
• The Offloader button opens the list of videos detected in the tab, with a choice of quality, the downloads in progress and a security panel.
• A switch turns it off completely: when off it observes no page and stores nothing.

REQUIRES A LOCAL HELPER (LINUX ONLY)
The extension detects the video; the download is done by a small program you install on your computer, which uses yt-dlp and ffmpeg. Without it, Offloader detects videos but cannot download them. Instructions: https://github.com/naelserin1/offloader

WHAT IT DOWNLOADS
• HLS and DASH video, including HLS with standard AES-128 encryption.
• Direct video files.
• Embedded players and pages of platforms that yt-dlp can read.

WHAT IT DOES NOT DO
• It does not bypass DRM. Video protected with Widevine, PlayReady or FairPlay is detected and reported; it is not downloaded.
• It sends nothing to any server: no accounts, telemetry or advertising.
• It does not run in private windows or on Firefox for Android.

WHAT DATA IT HANDLES
Only when you ask for a download, the extension passes the helper on your computer the address of the video and of the page, three request headers and the site cookies needed to fetch it. That data does not leave your computer and the cookies are deleted when the download ends. This is why Firefox says at install time that it handles "browsing activity" and "website content".

PERMISSIONS
• Access your data for all websites: to recognise the video on whatever page you are watching.
• Exchange messages with other programs: to talk to the local helper.

Respect the terms of the sites you use and the copyright of the content you download.
```

**Categories**: Download Management · Photos, Music & Videos

**License**: MIT License. El texto está en `LICENSE`, en la raíz del proyecto.

**Support email**: `<CORREO DE SOPORTE>`

**Support website / Homepage**: `https://github.com/naelserin1/offloader`

**Privacy policy**: marca la casilla y pega [privacidad.md](privacidad.md) (la parte en español y la parte en inglés).

**Notes for Reviewers**: pega [notas-revision.md](notas-revision.md) desde la raya.

**Capturas**: no son obligatorias, pero una ficha sin ellas se instala menos. Se generan con las pruebas de integración:

```bash
mkdir -p docs/capturas && SCREENSHOT_DIR=docs/capturas npm run test:integration
```
