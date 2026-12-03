# Política de privacidad de Offloader

Texto para el campo "Privacy Policy" de la ficha en addons.mozilla.org. Va en español y en inglés. Si cambia lo que la extensión le pasa al ayudante, cambia este texto y `data_collection_permissions` en `wxt.config.ts` a la vez.

---

## Español

**Offloader no envía ningún dato a su desarrollador ni a terceros.** No tiene servidores, cuentas, telemetría ni publicidad.

**Qué ve la extensión.** Para reconocer los vídeos de la página que estás viendo, Offloader observa las peticiones de red de esa pestaña y lee los elementos de vídeo de la página. Lo que detecta se guarda solo en la memoria del navegador, se borra al cerrar la pestaña o al apagar la extensión, y no sale del navegador. No funciona en ventanas privadas.

**Qué se entrega al ayudante local.** Offloader descarga los vídeos con un programa que instalas tú en tu propio equipo (el "ayudante"). Solo cuando pides una descarga, la extensión le pasa a ese programa:

- la dirección del vídeo y la de la página en la que está;
- tres cabeceras de la petición: `Referer`, `Origin` y `User-Agent`;
- las cookies necesarias para descargar ese vídeo: las del sitio que estás viendo y, si el vídeo se sirve desde otro sitio, solo las que ese sitio permite usar desde otros;
- el nombre para el archivo, tomado del título de la página.

Mozilla clasifica esta entrega como transmisión de "actividad de navegación" y "contenido de sitios web", y por eso Firefox la muestra al instalar la extensión. Esos datos no salen de tu equipo: el ayudante los usa para que `yt-dlp` descargue el vídeo del mismo sitio del que lo estás viendo, guarda las cookies en un archivo privado en memoria y las borra antes de dar la descarga por terminada. No se escriben en registros ni en historiales.

**Qué se guarda.** El ajuste de encendido o apagado, en el almacenamiento local de la extensión. Los vídeos descargados, en la carpeta que tengas configurada.

**Cómo controlarlo.** El interruptor de Offloader la apaga por completo: apagada no observa ninguna página y borra lo que había visto. Si desinstalas la extensión o el ayudante, no queda nada más que tus vídeos y el archivo de configuración del ayudante.

---

## English

**Offloader does not send any data to its developer or to third parties.** It has no servers, accounts, telemetry or advertising.

**What the extension sees.** To recognise the videos on the page you are watching, Offloader observes that tab's network requests and reads the page's video elements. What it detects is kept only in browser memory, is deleted when the tab is closed or the extension is switched off, and never leaves the browser. It does not run in private windows.

**What is handed to the local helper.** Offloader downloads videos through a program that you install on your own computer (the "helper"). Only when you ask for a download, the extension passes that program:

- the address of the video and of the page it is on;
- three request headers: `Referer`, `Origin` and `User-Agent`;
- the cookies needed to download that video: those of the site you are viewing and, if the video is served from another site, only the ones that site allows to be used cross-site;
- a file name, taken from the page title.

Mozilla classifies this hand-over as transmission of "browsing activity" and "website content", which is why Firefox shows it when you install the extension. That data does not leave your computer: the helper uses it so that `yt-dlp` can download the video from the same site you are watching it on, keeps the cookies in a private in-memory file, and deletes them before the download is reported as finished. They are never written to logs or history.

**What is stored.** The on/off setting, in the extension's local storage. The downloaded videos, in the folder you have configured.

**How to control it.** Offloader's switch turns it off completely: when off it observes no page and deletes what it had seen. If you uninstall the extension or the helper, nothing remains except your videos and the helper's configuration file.
