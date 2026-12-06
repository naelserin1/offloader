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

Para la publicación en GitHub (no para Mozilla) hay dos paquetes más: `npm run zip:chromium` deja `offloader-<versión>-chrome.zip`, para los navegadores basados en Chromium, y `npm run zip:helper` deja `offloader-helper-<versión>.zip`, el ayudante con sus instaladores.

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

## Subir una versión nueva

Con el complemento ya enviado, una versión nueva no pasa por "Submit a New Add-on":

1. En <https://addons.mozilla.org/developers/> abre **Offloader** → "Upload New Version" (o "Manage Status & Versions" → "Upload a New Version").
2. Sube `offloader-<versión>-firefox.zip`, marca solo Firefox y, cuando lo pida, `offloader-<versión>-sources.zip`.
3. En las notas de la versión resume qué cambia, y en "Notes for Reviewers" vuelve a pegar [notas-revision.md](notas-revision.md).
4. Si cambian el resumen, la descripción o la política de privacidad, actualízalos en "Edit Product Page" con los textos de abajo.

Se puede subir una versión nueva aunque la anterior siga esperando revisión.

## La ficha

**Name**

```
Offloader
```

**Summary** (el formulario limita la longitud; estos rondan los 200 caracteres)

Español:

```
Descarga el vídeo que estás viendo, o solo su audio, y las presentaciones y documentos de la página, a la carpeta que elijas. Necesita un ayudante local con yt-dlp (Linux, macOS, Windows). No salta DRM ni envía nada a ningún servidor.
```

Inglés:

```
Download the video you are watching, or just its audio, and the page's presentations and documents, to the folder you choose. Requires a local helper with yt-dlp (Linux, macOS, Windows). Does not bypass DRM and sends nothing to any server.
```

**Description**

Español:

```
Offloader guarda el vídeo que estás viendo, y las presentaciones y documentos de la página, para que los tengas sin conexión: la clase de un curso con sus diapositivas, una grabación, una película, un vídeo público. Es una herramienta de uso personal, para contenido al que ya tienes acceso.

CÓMO SE USA
• Alt + doble clic sobre el vídeo: lo descarga con lo que tengas elegido en las opciones. Un aviso en la esquina muestra el progreso.
• El icono de Offloader abre la lista de vídeos detectados en la pestaña. En cada uno eliges la calidad, solo el audio o el idioma del audio, y ves las descargas en curso y un panel de seguridad.
• La pestaña Documentos lista las presentaciones y documentos de la página. Se bajan uno a uno o todos de una vez.
• Tú eliges la carpeta: «Cambiar» abre el diálogo de carpetas de tu sistema, y las últimas que usaste quedan a un clic.
• En las opciones fijas lo que se baja por defecto: vídeo o solo audio, calidad máxima, formato (MP4 o MKV; MP3, M4A u Opus), subtítulos incrustados, idioma del audio y el atajo.
• Un interruptor la apaga del todo: apagada no observa ninguna página ni guarda nada.

NECESITA UN AYUDANTE LOCAL (LINUX, MACOS Y WINDOWS)
La extensión detecta el vídeo; la descarga la hace un programa pequeño que instalas en tu equipo y que usa yt-dlp y ffmpeg. Sin él, Offloader detecta vídeos pero no puede descargarlos. Instrucciones para cada sistema: https://github.com/naelserin1/offloader

QUÉ DESCARGA
• Vídeo en HLS y DASH, incluido HLS con cifrado AES-128 estándar.
• Archivos de vídeo directos.
• Reproductores incrustados y páginas de plataformas que yt-dlp sabe leer.
• Solo el audio de cualquiera de ellos.
• Presentaciones y documentos: PDF, PowerPoint, Keynote, OpenDocument, Word y Excel, enlazados o en un visor, y los de Google Slides, Docs y Sheets.
• Muchas descargas seguidas: bajan tres a la vez y el resto espera en cola.

QUÉ NO HACE
• No salta protecciones DRM. El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se descarga. Las películas y series de las plataformas de suscripción van protegidas así.
• No envía nada a ningún servidor: no hay cuentas, telemetría ni publicidad.
• No funciona en ventanas privadas ni en Firefox para Android.

QUÉ DATOS MANEJA
Solo cuando pides una descarga, la extensión le pasa al ayudante de tu equipo la dirección del vídeo o del documento y la de la página, tres cabeceras de la petición, las cookies del sitio que hacen falta para bajarlo, el nombre para el archivo y lo que has elegido (calidad, formato, idiomas). Al cambiar de carpeta le pasa la ruta que elijas. Esos datos no salen de tu equipo y las cookies se borran al terminar. Por eso Firefox indica al instalarla que maneja "actividad de navegación" y "contenido de sitios web".

PERMISOS
• Acceder a los datos de todos los sitios: para reconocer el vídeo en la página que estés viendo, sea cual sea.
• Intercambiar mensajes con otros programas: para hablar con el ayudante local.

Respeta las condiciones de los sitios que usas y los derechos de autor del contenido que descargas.
```

Inglés:

```
Offloader saves the video you are watching, and the page's presentations and documents, so you can use them offline: a course lesson with its slides, a recording, a film, a public video. It is a personal-use tool for content you already have access to. The interface is in Spanish.

HOW TO USE IT
• Alt + double-click the video: it downloads with what you chose in the options. A notice in the corner shows the progress.
• The Offloader button opens the list of videos detected in the tab. For each one you pick the quality, audio only or the audio language, and you see the downloads in progress and a security panel.
• The Documents tab lists the page's presentations and documents. Download them one by one or all at once.
• You choose the folder: "Cambiar" opens your system's folder dialog, and the last folders you used are one click away.
• The options set the defaults: video or audio only, maximum quality, format (MP4 or MKV; MP3, M4A or Opus), embedded subtitles, audio language and the shortcut.
• A switch turns it off completely: when off it observes no page and stores nothing.

REQUIRES A LOCAL HELPER (LINUX, MACOS AND WINDOWS)
The extension detects the video; the download is done by a small program you install on your computer, which uses yt-dlp and ffmpeg. Without it, Offloader detects videos but cannot download them. Instructions for each system: https://github.com/naelserin1/offloader

WHAT IT DOWNLOADS
• HLS and DASH video, including HLS with standard AES-128 encryption.
• Direct video files.
• Embedded players and pages of platforms that yt-dlp can read.
• Just the audio of any of them.
• Presentations and documents: PDF, PowerPoint, Keynote, OpenDocument, Word and Excel, linked or shown in a viewer, and Google Slides, Docs and Sheets.
• Many downloads in a row: three run at a time and the rest wait in a queue.

WHAT IT DOES NOT DO
• It does not bypass DRM. Video protected with Widevine, PlayReady or FairPlay is detected and reported; it is not downloaded. Films and series on subscription platforms are protected that way.
• It sends nothing to any server: no accounts, telemetry or advertising.
• It does not run in private windows or on Firefox for Android.

WHAT DATA IT HANDLES
Only when you ask for a download, the extension passes the helper on your computer the address of the video or document and of the page, three request headers, the site cookies needed to fetch it, the file name and what you chose (quality, format, languages). When you change the folder it passes the path you choose. That data does not leave your computer and the cookies are deleted when the download ends. This is why Firefox says at install time that it handles "browsing activity" and "website content".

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
