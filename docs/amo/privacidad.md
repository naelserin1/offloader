# Política de privacidad de Offloader

Texto para el campo "Privacy Policy" de la ficha en addons.mozilla.org. Va en español y en inglés. Si cambia lo que la extensión le pasa al ayudante, cambia este texto y `data_collection_permissions` en `wxt.config.ts` a la vez.

---

## Español

**Offloader no envía ningún dato a su desarrollador ni a terceros.** No tiene servidores, cuentas, telemetría ni publicidad.

**Qué ve la extensión.** Para reconocer los vídeos, las presentaciones y los documentos de la página que estás viendo, Offloader observa las peticiones de red de esa pestaña y lee los elementos de vídeo, los enlaces a documentos y los visores incrustados de la página. Lo que detecta se guarda solo en la memoria del navegador, se borra al cerrar la pestaña o al apagar la extensión, y no sale del navegador. Offloader no descarga ningún documento por su cuenta: solo cuando tú lo pides. No funciona en ventanas privadas.

**Qué se entrega al ayudante local.** Offloader descarga los vídeos y los documentos con un programa que instalas tú en tu propio equipo (el "ayudante"). Solo cuando pides una descarga, la extensión le pasa a ese programa:

- la dirección del vídeo o del documento y la de la página en la que está;
- tres cabeceras de la petición: `Referer`, `Origin` y `User-Agent`;
- las cookies necesarias para descargarlo: las del sitio que estás viendo y, si se sirve desde otro sitio, solo las que ese sitio permite usar desde otros;
- el nombre para el archivo, tomado del título de la página o, en un documento, del texto de su enlace o del nombre que le da el sitio;
- lo que has elegido para esa descarga: calidad, vídeo o solo audio, formato, idiomas de subtítulos e idioma del audio; en un documento, de qué tipo es.

Mozilla clasifica esta entrega como transmisión de "actividad de navegación" y "contenido de sitios web", y por eso Firefox la muestra al instalar la extensión. Esos datos no salen de tu equipo: el ayudante los usa para descargar el vídeo o el documento del mismo sitio en el que lo estás viendo, guarda las cookies en un archivo privado que solo tu usuario puede leer (en Linux, en memoria) y las borra antes de dar la descarga por terminada. No se escriben en registros ni en historiales.

**La carpeta de destino.** Cuando cambias la carpeta donde se guardan las descargas, la extensión le pasa al ayudante la ruta que escribes, o le pide que abra el diálogo de carpetas de tu sistema. El ayudante le dice a la extensión en qué carpeta guarda, cuánto sitio queda y las últimas carpetas que usaste, para enseñártelo. Esas rutas no se guardan en el navegador ni salen de tu equipo.

**Qué se guarda.** Tus ajustes (encendido o apagado y las opciones de descarga), en el almacenamiento local de la extensión. La carpeta de destino y las últimas que usaste, en el archivo de configuración del ayudante. Lo descargado, en la carpeta que elijas.

**Cómo controlarlo.** El interruptor de Offloader la apaga por completo: apagada no observa ninguna página y borra lo que había visto. Si desinstalas la extensión o el ayudante, no queda nada más que tus descargas y el archivo de configuración del ayudante.

---

## English

**Offloader does not send any data to its developer or to third parties.** It has no servers, accounts, telemetry or advertising.

**What the extension sees.** To recognise the videos, presentations and documents on the page you are viewing, Offloader observes that tab's network requests and reads the page's video elements, its links to documents and its embedded viewers. What it detects is kept only in browser memory, is deleted when the tab is closed or the extension is switched off, and never leaves the browser. Offloader never fetches a document on its own: only when you ask for it. It does not run in private windows.

**What is handed to the local helper.** Offloader downloads videos and documents through a program that you install on your own computer (the "helper"). Only when you ask for a download, the extension passes that program:

- the address of the video or document and of the page it is on;
- three request headers: `Referer`, `Origin` and `User-Agent`;
- the cookies needed to download it: those of the site you are viewing and, if it is served from another site, only the ones that site allows to be used cross-site;
- a file name, taken from the page title or, for a document, from its link text or the name the site gives it;
- what you chose for that download: quality, video or audio only, format, subtitle languages and audio language; for a document, its type.

Mozilla classifies this hand-over as transmission of "browsing activity" and "website content", which is why Firefox shows it when you install the extension. That data does not leave your computer: the helper uses it to download the video or document from the same site you are viewing it on, keeps the cookies in a private file that only your user can read (in memory on Linux), and deletes them before the download is reported as finished. They are never written to logs or history.

**The destination folder.** When you change the folder where downloads are saved, the extension passes the helper the path you type, or asks it to open your system's folder dialog. The helper tells the extension which folder it saves to, how much space is left and the last folders you used, so that it can show them to you. Those paths are not stored in the browser and do not leave your computer.

**What is stored.** Your settings (the on/off switch and the download options), in the extension's local storage. The destination folder and the last ones you used, in the helper's configuration file. Your downloads, in the folder you choose.

**How to control it.** Offloader's switch turns it off completely: when off it observes no page and deletes what it had seen. If you uninstall the extension or the helper, nothing remains except your downloads and the helper's configuration file.
