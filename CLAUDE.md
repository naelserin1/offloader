# Offloader

Extensión de navegador (Manifest V3) para descargar el vídeo que se está viendo, o solo su audio, y las presentaciones y documentos de la página, a la carpeta que el usuario elija, y tenerlo offline. Herramienta de uso personal, para contenido al que el usuario ya tiene acceso.

**Para todos los sistemas y navegadores habituales** (desde la 0.2.0): Linux, macOS y Windows; Firefox y LibreWolf por un lado, Chrome, Brave, Edge, Vivaldi y Chromium por otro. La extensión es la misma en todos; lo que cambia de un sistema a otro es el ayudante local.

**El usuario usa Firefox en Linux**: es lo que hay que probar primero y a mano. macOS y Windows no se pueden probar en este equipo: los cubren las pruebas automáticas de GitHub (`.github/workflows/ci.yml`). No des por probado en un navegador de esos sistemas lo que solo ha pasado ahí.

Primer objetivo: las clases de cursos en línea, con su material (diapositivas, apuntes). Después: clases grabadas (Zoom, Loom, Drive), YouTube, redes y vídeos largos como películas, siempre que no lleven DRM.

**El proyecto es público.** En código, pruebas, documentación, ficha y mensajes de commit no se nombra ninguna plataforma de cursos concreta ni se copian sus rutas: se describe lo que Offloader sabe hacer y se usan dominios de ejemplo (`academia.test`).

Idioma: conversación, documentación y textos de la UI en español. Identificadores de código en inglés.

## Estado

La extensión **detecta** vídeos y los **descarga** desde el popup a través del ayudante local: HLS, DASH y archivos directos, con calidad a elegir o **solo audio**, progreso y cancelación. Desde la 0.3.0 detecta y guarda también **presentaciones y documentos**, deja **elegir la carpeta de destino** desde la propia extensión, ofrece el **idioma del audio** cuando el vídeo trae varias pistas y pone en **cola** lo que pase de tres descargas a la vez. Tiene **interruptor de apagar y encender**, **página de opciones**, el ayudante corre en **Linux, macOS y Windows** (con las descargas **aisladas en un sandbox** en Linux), y el popup tiene identidad visual propia con un panel de seguridad. El usuario ya ha descargado con ella una clase real de un curso. Al cerrar cada etapa, actualiza esta sección y la de comandos para que describan lo que existe de verdad.

- [x] Etapa 1 — Esqueleto WXT + TypeScript, manifest, ID fijo, popup vacío, `git init`
- [x] Etapa 2 — Detección por red y en página, iframes incrustados, DRM, popup con lista y diagnóstico
- [x] **Punto de control** — diagnóstico real de una plataforma de cursos (ver "El caso de referencia")
- [x] Etapa 4 — Ayudante local y descarga de HLS, DASH y archivos directos
- [x] **Prueba real** — el usuario descargó una clase real (HLS con AES-128) tras instalar el ayudante y `python-pycryptodomex`
- [x] **Endurecimiento** — auditoría de seguridad y sus correcciones, sandbox, interruptor de encendido y rediseño (ver "Seguridad" y "Diseño")
- [ ] Etapa 3 — Descarga directa con `chrome.downloads` cuando no hay ayudante. Con ayudante ya funciona; esto solo cubre el caso de no tenerlo
- [x] Etapa 5 — Reproductores incrustados y descarga por la dirección de la página (YouTube, Vimeo, Loom, Zoom, Drive…)
- [x] Etapa 6 — Gesto Alt + doble clic y aviso en la página
- [x] **Multiplataforma (0.2.0)** — ayudante e instalador para Linux, macOS y Windows, registro en siete navegadores, solo audio, MKV, subtítulos, página de opciones, pruebas automáticas en los tres sistemas
- [x] **0.3.0** — carpeta de destino elegible (diálogo del sistema, ruta escrita, recientes, espacio libre), presentaciones y documentos (PDF, PowerPoint, Keynote, OpenDocument, Word, Excel; enlaces, visores incrustados, respuestas de red y Google Slides/Docs/Sheets), idioma del audio y cola de descargas. **Publicada en GitHub** el 6 de diciembre de 2026 (<https://github.com/naelserin1/offloader/releases/tag/v0.3.0>, con los tres paquetes); sin enviar a Mozilla
- [ ] Etapa 7 — Acabado: falta el historial. Las opciones, el aviso de DRM y el README ya existen
- [x] **Publicación en addons.mozilla.org** — la 0.1.0 se envió el 3 de diciembre de 2026 y está **aprobada y pública** en <https://addons.mozilla.org/firefox/addon/offloader/> (comprobado el 6 de diciembre de 2026 con `curl -s https://addons.mozilla.org/api/v5/addons/addon/offloader/`: `status` `public`, versión 0.1.0). El README ya manda ahí. Cómo se preparó, en "Publicación en Firefox". Licencia: MIT (`LICENSE`). Repositorio público: <https://github.com/naelserin1/offloader>. **Ni la 0.2.0 ni la 0.3.0 están enviadas a Mozilla**: subirlas es cosa del usuario, con su cuenta ("Subir una versión nueva" en `docs/amo/envio.md`). Quien la instale del catálogo recibe cada versión nueva sola en cuanto Mozilla la apruebe

### El caso de referencia

Una plataforma de cursos real, diagnosticada con la propia extensión (Firefox 161, una clase de 45 min a 1080p). Es el caso que hay que seguir soportando:

- **HLS sin DRM**, reproducido con MSE. La lista maestra se sirve desde una dirección de API **sin extensión**, reconocible solo por su `Content-Type: application/vnd.apple.mpegurl`. Calidades 1080p, 720p y 480p.
- Los segmentos `.ts` salen de una CDN que es **otro sitio** distinto del de la página.
- El vídeo está en el frame principal, sin iframe de terceros.
- El manifiesto solo se puede leer con la sesión del navegador: la autenticación va por cookies.
- El vídeo va cifrado con **AES-128** estándar; la clave se pide al propio sitio como `application/octet-stream`, sin extensión. El popup lo indica ("cifrado AES-128").

`test/fixtures/private.html` reproduce ese caso: manifiesto sin extensión, sesión por cookie y AES-128.

## Reglas fijas

1. **Nunca saltar DRM.** Widevine, PlayReady y FairPlay se detectan y se avisan al usuario; no se añade extracción de claves, ni parches de EME, ni nada equivalente. HLS con AES-128 estándar sí está soportado: forma parte del protocolo y `yt-dlp`/`ffmpeg` lo manejan.
2. **Las cookies no salen del equipo, y van acotadas.** Solo al descargar, y solo de la extensión al ayudante. Las de la página que el usuario está viendo van enteras; las de la URL del vídeo van enteras solo si es del mismo sitio que la página, y si es de otro sitio solo las que ese sitio marcó `SameSite=None` (`lib/cookies.ts`, `lib/security/origin.ts`). El ayudante las guarda `0600` en una carpeta solo del usuario (en Linux la de ejecución, que es memoria; en macOS y Windows su carpeta temporal, que es disco: `private_root`) y **las borra antes de avisar de que la descarga terminó**. Nunca se escriben en logs, en el historial ni en el diagnóstico. Un caso a vigilar: cuando `yt-dlp` delega una descarga en `ffmpeg`, le pasa las cookies por línea de comandos, visibles para otros procesos. Para AES-128 sin `pycryptodomex` el ayudante corta la descarga antes de que ocurra; en otros casos de delegación (directos en vivo) sigue pudiendo pasar.
3. **El ayudante no usa shell.** `subprocess` con lista de argumentos y `--` antes de la URL. Nada de `shell=True` ni de interpolar cadenas en comandos.
4. **Validar todo lo que llega al ayudante.** Solo URLs `http(s)`, nombre de archivo saneado, salida siempre dentro de la carpeta configurada. El manifiesto del host limita `allowed_origins` al ID de Offloader. La carpeta de destino solo la cambia el usuario, desde una página de la propia extensión (`POPUP_REQUESTS` en `background.ts`), y el ayudante la valida (`check_folder`): ruta absoluta, ya resuelta, sin tramos ocultos y fuera de las carpetas del sistema. Una descarga nunca lleva carpeta: va a la que haya.
5. **`webRequest` es solo de observación.** No se bloquean ni modifican peticiones.
6. **Sin telemetría, y lo que se pide por cuenta propia va acotado.** Lo único que la extensión pide sin que el usuario pulse nada es releer un manifiesto HLS/DASH y, si es una lista maestra, su primera variante: de ahí salen las calidades, el cifrado y el DRM (`inspect` y `guardedFetch` en `entrypoints/background.ts`). Como la URL la elige la página, hay cuatro límites que no se quitan: solo manifiestos **vistos en la red** (nunca uno que la página solo declara en el DOM); con la sesión del usuario solo si es del **mismo sitio** que la página; **nunca a la red local** desde una página que no lo es; y **sin seguir redirecciones**. Todo lo demás son descargas que pide el usuario. **Un documento no se pide nunca por cuenta propia**: se lista por su dirección y por las cabeceras de la respuesta que ya vio el navegador, y solo lo baja el ayudante cuando el usuario pulsa.
7. **El diagnóstico no filtra nada.** Lo que copia el botón pasa por `redactUrl`: sin query, sin fragmento y sin tramos de ruta que parezcan identificadores. Del recuento de peticiones y de los frames solo salen host, tipo de contenido y extensión, nunca rutas. Nunca cookies ni cabeceras de sesión.
8. **Lo que lee contenido de Internet corre aislado (en Linux).** `yt-dlp`, `ffmpeg` y la descarga de documentos (el propio ayudante relanzado con `--fetch`) leen lo que viene de fuera, así que el ayudante los lanza dentro de bubblewrap (`sandbox_command` en `host/offloader_host.py`): sistema en solo lectura, sin ver la carpeta personal ni la de ejecución, y escritura solo en una **zona de trabajo** dentro de la carpeta de destino (`.offloader-<pid>-…`, `make_work_dir`). Lo que el usuario ya tenía en esa carpeta no se puede tocar desde dentro; el archivo terminado lo saca el ayudante con `place`, sin pisar ninguno. No lo debilites para "arreglar" una descarga; si algo falla dentro, entiende por qué. Sin bubblewrap se descarga sin aislar y el popup lo avisa. Única excepción a "sin ver la carpeta personal", y es de solo lectura: si `yt-dlp` o `ffmpeg` están instalados ahí, se destapa el propio programa (su archivo o su entorno virtual de `pipx`), nunca una carpeta de uso general (`home_visible`). En macOS y Windows no hay aislamiento equivalente: el panel de seguridad lo dice como un hecho, no como un aviso que el usuario pueda arreglar.
9. **Apagado es apagado.** Con el interruptor en off no se observa la red (se quitan los listeners), no se escanea ninguna página, no se guarda nada y se borra lo que se había visto. El background es quien manda: descarta lo que le llegue aunque un content script antiguo siga hablando.
10. **Mínimo privilegio en el manifest.** Solo los permisos que usa el código, política de contenido estricta en producción (sin scripts ni estilos en línea, sin `eval`) y `incognito: not_allowed`. Un permiso nuevo entra cuando hay código que lo necesita, no antes.

## Cómo se usa

- **Alt + doble clic sobre el vídeo** (⌥ Opción en un Mac): descarga con lo elegido en las opciones. Un aviso en la esquina de la página muestra el progreso y dónde quedó el archivo. El doble clic sin Alt no se toca (sigue siendo pantalla completa). Se puede desactivar en las opciones.
- **Icono de Offloader**: popup con los vídeos detectados en la pestaña, teclas de calidad y de **solo audio**, teclas de **idioma** si el vídeo trae varias pistas de audio, descargas en curso, cancelar y abrir carpeta.
- **Pestaña Documentos**: las presentaciones y documentos de la página, con un botón por fila y **Descargar todos**. Una página que solo tiene documentos abre el popup por ahí.
- **Barra de carpeta**, abajo en el popup: dónde se guarda, cuánto sitio queda y **Cambiar**, que abre el diálogo de carpetas del sistema.
- **Opciones** (enlace en el pie del popup; se abren en una pestaña): arriba, la **carpeta de destino** (diálogo del sistema, ruta escrita y las usadas antes); después qué se baja por defecto (vídeo o solo audio), calidad máxima, contenedor (MP4 o MKV), formato de audio (MP3, M4A, Opus), idiomas de subtítulos a incrustar, idioma preferido del audio y el atajo. Abajo, el estado del ayudante.
- Destino: por defecto la carpeta de vídeos del sistema más `Offloader` (`~/Videos/Offloader` en Linux, `~/Movies/Offloader` en macOS, `Vídeos\Offloader` en Windows). El usuario la cambia desde la extensión; queda apuntada en el `config.json` del ayudante (`outDir` y `recentDirs`), así que vale para todos sus navegadores. El nombre del archivo es el título de la clase o, en un documento, el texto de su enlace.

## Arquitectura

```
 Página e iframes ─► content script ──┐ <video>, título, Alt+doble clic, señal de DRM
 Peticiones ───────► webRequest ──────┤
                                      ▼
                         service worker (background)
                         · clasifica y guarda candidatos por pestaña y frame
                         · decide la estrategia de descarga
                              │                      │
                   sin ayudante│                      │con ayudante (connectNative)
                              ▼                      ▼
                   chrome.downloads          host/offloader_host.py
                   (solo archivos directos)  └─► yt-dlp + ffmpeg ─► ~/Videos/Offloader/
```

**Candidatos**, por orden de preferencia:

1. La propia página (`page`), si es de una plataforma que `yt-dlp` sabe leer (`lib/detect/pages.ts`), y los iframes de reproductores conocidos (`embed`, `lib/detect/embeds.ts`). Se le pasa a `yt-dlp` la dirección, no un manifiesto. En una plataforma conocida lo visto en la red se oculta: son trozos sueltos.
2. Manifiesto HLS/DASH sin DRM detectado por red, con sus cabeceras (`Referer`, `Origin`, `User-Agent`).
3. Archivo directo (`video/*`, `.mp4`, `.webm`…).

Aparte van los **documentos** (`doc`, `lib/detect/docs.ts`): no compiten con los vídeos, tienen su pestaña, su tope (`MAX_DOCS`) y no los baja el gesto. `visibleCandidates` es solo de vídeo; `visibleDocs` agrupa las formas de guardar un mismo documento.

Los cursos suelen incrustar el vídeo en un iframe de otro dominio: el content script corre en todos los frames y la URL del iframe se pasa a `yt-dlp` con la página del curso como `Referer`.

Sobre la descarga por dirección:

- El candidato `page` sale de la URL de la pestaña (`withPageCandidate`), no de nada que diga la página. Su `source` es `page`, para que un escaneo del DOM no lo borre.
- Para páginas e incrustados no se conocen las calidades de antemano: el popup ofrece topes fijos (1080p, 720p, 480p) y `yt-dlp` coge la mejor que no pase del tope.
- **"Probar con la dirección de esta página"** (`download-page`) sirve para cualquier sitio: `yt-dlp` busca el vídeo en el HTML. La URL la lee el background de la pestaña; el popup no la manda.
- **Sesión por defecto** (`lib/download/session.ts`): con sesión todo lo que sale de la página que se está viendo (streams, archivos, incrustados); **sin sesión** la página de una plataforma pública como YouTube, porque el vídeo baja igual y usar la cuenta con una herramienta automática puede hacer que la plataforma la limite. Zoom y Drive van con sesión. En las filas `page` hay una casilla "Con mi sesión" para cambiarlo.
- **YouTube y el motor de JavaScript**: sin uno, `yt-dlp` funciona pero avisa de que puede ofrecer menos calidades. El ayudante busca `deno`, `node`… fuera de la carpeta personal (dentro del sandbox no existe) y lo dice en `pong.jsRuntime`; si no hay, el popup lo avisa en las filas de YouTube. En este equipo no hay: `node` está instalado con mise en la carpeta personal. Se arregla con `sudo pacman -S deno yt-dlp-ejs`.

**Estado**: candidatos en `storage.session`. El background es un service worker en Chromium y una página de eventos en Firefox; los dos se descargan cuando están ociosos, así que no guardes estado en variables globales. Historial y ajustes en `storage.local`.

**Diferencias entre navegadores**: están en `wxt.config.ts` (ID y manifest) y en `entrypoints/background.ts` (`extraHeaders` solo existe en Chromium; el origen de una petición es `initiator` en Chromium y `originUrl` en Firefox). Usa `import.meta.env.FIREFOX` para bifurcar y `browser` de `wxt/browser`, nunca `chrome.*` directo.

**Ayudante** (`host/offloader_host.py`): native messaging, JSON con prefijo de 4 bytes. Mensajes `ping`, `download`, `cancel`, `reveal`, `set-folder`, `pick-folder`; eventos `pong`, `progress`, `done`, `cancelled`, `error`, `folder`, `waiting` (tipos en `lib/types.ts`: `HostRequest`, `HostEvent`). Nombre del host: `com.offloader.host`. Lanza `yt-dlp` y traduce su salida a progreso; los documentos los baja él mismo (`fetch_document`), hablando igual que `yt-dlp` para que el progreso sea el mismo código. Sin ayudante instalado no se descarga nada todavía, y el popup explica cómo instalarlo en el sistema del usuario.

**Extensión y ayudante se actualizan por separado**, así que tienen que entenderse entre versiones:

- El `pong` dice `version`, `platform` (`linux`, `mac`, `win`) y `features` (`audio`, `container`, `subtitles` desde la 0.2.0; `folder`, `documents`, `audiolang`, `queue` desde la 0.3.0), además de `outDir`, `recentDirs`, `freeBytes` y `picker` (si hay con qué abrir el diálogo de carpetas). La extensión solo pide lo que el ayudante anuncia (`hostOptions` en `lib/download/options.ts`): uno antiguo ignoraría un campo que no conoce y bajaría otra cosa sin avisar.
- Con el ayudante de la 0.1.0 (no anuncia nada) el vídeo se descarga como siempre; la tecla "Audio" sale apagada y el popup y las opciones dicen que hay que actualizarlo. Con el de la 0.2.0 siguen el audio y el MKV; los documentos se listan apagados, las teclas de idioma también, y la carpeta se enseña pero no se puede cambiar. `helperOutdated` es "le falta alguna función" y `missingFeatures` dice cuáles, para que el aviso nombre lo que falta y nada más. `download.mjs` lo prueba con los ayudantes 0.1.0 y 0.2.0 de verdad, sacados del historial de git (`OLD_HELPERS`).
- Al añadir una opción nueva a `HostRequest`: anúnciala en `FEATURES`, pídela solo si está anunciada y haz que el ayudante siga aceptando peticiones sin ella.
- `pong.problem` es un texto del ayudante para cuando responde pero algo le impide descargar y sabe explicarlo (hoy: `yt-dlp` instalado donde el aislamiento no puede usarlo). El popup lo enseña en vez del aviso genérico.

**El ayudante en cada sistema** (`platform_name`, `IS_WINDOWS`, `IS_MAC`):

- Configuración: `~/.config/offloader/config.json`, `~/Library/Application Support/Offloader/config.json`, `%APPDATA%\Offloader\config.json`.
- `yt-dlp` y `ffmpeg` se buscan en el `PATH` más unas carpetas de costumbre (`extra_bin_dirs`): en macOS un programa gráfico arranca sin Homebrew en el `PATH`, y en Windows lo recién instalado con winget no aparece hasta reiniciar.
- La versión de `yt-dlp` y si puede descifrar AES-128 se le preguntan a él (`probe_ytdlp`, una vez por proceso), no al Python del ayudante: en macOS y Windows `yt-dlp` trae su propio Python.
- En Windows los procesos se paran con `taskkill /T /F` y para saber si uno vive se usa `OpenProcess`: `os.kill(pid, 0)` ahí manda una señal de consola.
- El lanzador de Windows es un `.bat`, y `cmd.exe` no los lee en UTF-8: una ruta con tilde escrita tal cual (`C:\Users\José\…`) llegaría rota. Por eso no lleva rutas literales si puede evitarlo (`bat_path` en `install.py`): el ayudante se nombra con `%~dp0` y Python por su variable de entorno (`%LOCALAPPDATA%\…`).
- El progreso de una descarga en dos partes (vídeo y audio por separado) es un solo recorrido de 0 a 100 (`Plan`): `yt-dlp` dice de antemano qué partes va a bajar.
- Al cancelar se borran todos los restos de esa descarga; al fallar, solo los temporales (`cleanup_leftovers`).
- **Cola** (`Slots`): tres descargas a la vez; las siguientes esperan por orden, hasta 40, y lo dicen con la etapa `queued`. Solo para peticiones con `queue: true`: sin eso, la cuarta se rechaza como siempre.
- **Idioma del audio** (`audioLangs` en la petición): selectores de formato de `yt-dlp` que prefieren la pista en ese idioma y, si no la hay, caen en lo de siempre. Las teclas salen de `audioLangs` del manifiesto (HLS `EXT-X-MEDIA`, DASH `lang`), solo si hay dos o más idiomas.
- **Diálogo de carpetas** (`run_picker`): en Linux el portal del escritorio por `gi`, y si no `zenity`, `kdialog`, `qarma`, `yad` o tk; en macOS `osascript`; en Windows tk o PowerShell. Uno a la vez, con latidos `waiting` mientras está abierto. `OFFLOADER_PICKER=<método>` lo limita a uno: las pruebas lo fijan a `zenity` y ponen uno de mentira delante en el `PATH`, para no abrir nunca el de verdad.

Cómo va una descarga:

1. El popup pide `download` al background con el candidato, el nombre y lo elegido (una calidad o solo audio). Solo se aceptan peticiones que vengan de una página de la propia extensión. El contenedor, el formato de audio y los subtítulos no viajan en la petición: el background los lee de los ajustes.
2. El background comprueba que el candidato existe, que no lleva DRM y que el ayudante responde; reúne las cookies de las URLs implicadas y se lo pasa todo al ayudante.
3. El ayudante valida, escribe las cookies en un temporal `0600`, lanza `yt-dlp` (o la descarga del documento) en su zona de trabajo y va mandando `progress`. Al acabar mueve el archivo a la carpeta de destino. Esa carpeta sale de su configuración (`~/.config/offloader/config.json`), nunca de la petición de descarga; cambiarla es otro mensaje (`set-folder`, `pick-folder`), que solo sale de las páginas de la extensión y se contesta con `folder` (emparejado por `id` en `NativeLink.askFolder`).
4. La lista de descargas vive en `storage.session` (`lib/download/jobs-store.ts`) y el popup la pinta en vivo.

El puerto con el ayudante vive en la memoria del background. Si el background se descarga, el puerto se cierra y el ayudante cancela lo que tuviera; por eso manda latidos mientras une vídeo y audio, y por eso al arrancar el background marca como interrumpidas las descargas que quedaron "en marcha".

**Vídeo cifrado con AES-128**: `yt-dlp` solo lo descifra por sí mismo con el módulo `pycryptodomex`. Sin él delega en `ffmpeg`, que en las pruebas no manda la cookie de sesión y recibe un 403. El ayudante dice en `pong` si puede descifrar (`crypto`); si no puede, el popup desactiva "Descargar" en los vídeos AES-128 y dice qué instalar (`sudo pacman -S python-pycryptodomex`).

## Estructura

Lo que existe hoy:

```
entrypoints/
  background.ts        webRequest → candidatos; lee manifiestos; contador; reinicio por pestaña
  content.ts           en todos los frames: <video>, iframes conocidos, evento `encrypted`
  popup/               lista de candidatos, aviso de DRM, "Copiar diagnóstico"
  options/             página de opciones (en una pestaña): valores por defecto y estado del ayudante
lib/
  types.ts             Candidate, TabState y los mensajes content ↔ background
  detect/classify.ts   URL + content-type → hls | dash | direct | ignorar
  detect/manifest.ts   parseHls / parseDash: calidades, listas hijas, DRM
  detect/drm.ts        sistemas DRM por UUID, cajas PSSH
  detect/embeds.ts     reproductores de terceros reconocidos por URL de iframe
  detect/pages.ts      plataformas cuya página sabe leer yt-dlp (YouTube, Vimeo, Zoom…)
  detect/docs.ts       presentaciones y documentos: tipos, visores, exportación de Google, nombre
  detect/state.ts      transformaciones puras de TabState
  detect/store.ts      TabState en storage.session, con cola por pestaña
  detect/deepscan.ts   inspección de un frame bajo demanda (la inyecta el popup)
  download/jobs.ts     transformaciones puras de la lista de descargas
  download/jobs-store.ts  esa lista en storage.session
  download/native.ts   puerto con el ayudante (NativeLink): ping, envío, cierre al quedar ocioso
  download/session.ts  si una descarga lleva la sesión del usuario cuando no se dice nada
  download/options.ts  qué se le pide al ayudante (audio, contenedor, subtítulos, idioma, documento, cola) según lo que anuncia
  download/router.ts   qué vídeo baja el gesto Alt + doble clic (pickQuick)
  ui/toast.ts          el aviso que se pinta dentro de la página (shadow root cerrado, solo CSSOM)
  ui/toast-state.ts    qué dice ese aviso en cada momento
  security/origin.ts   mismo sitio, red local, qué se puede releer y con qué cookies
  security/posture.ts  los sellos del panel de seguridad, a partir del estado real
  settings.ts          ajustes en storage.local: encendido, atajo y opciones de descarga
  cookies.ts           cookies que acompañan a una descarga, acotadas por sitio
  filename.ts          nombre propuesto a partir del título y la ruta de la página
  diagnostics.ts       redactUrl y texto del diagnóstico
  hints.ts             qué decir cuando la lista sale vacía o falta algo, según el sistema del usuario
  format.ts            tamaños, calidades, velocidad, tiempo restante, etiqueta de carpeta y espacio libre
host/
  offloader_host.py    el ayudante: valida, lanza yt-dlp, baja documentos, cambia de carpeta, informa del progreso (Linux, macOS, Windows)
  install.py           el instalador: copia el ayudante, escribe su lanzador y lo registra en cada navegador
  install.sh · .bat    atajos de install.py (buscan un Python 3.9 o posterior)
  uninstall.sh · .bat  atajos de install.py --uninstall
  test_host.py         unittest del ayudante
  test_install.py      unittest del instalador, en una carpeta personal desechable
  test_e2e.py          instala en una carpeta temporal, arranca el lanzador como un navegador y descarga de verdad
scripts/               make-fixtures.sh · serve-fixtures.mjs · package-helper.py
.github/workflows/     ci.yml: extensión en Linux; ayudante en Linux, macOS y Windows
test/unit/             vitest sobre lib/
test/integration/      harness.mjs (Firefox por Marionette, Chromium por CDP) · detect.mjs · download.mjs
test/fixtures/         páginas de prueba; media/ se genera y no va a git
docs/amo/              envío a addons.mozilla.org: pasos y ficha, privacidad, notas de revisión
README.md              qué es, requisitos e instalación, para quien llega de fuera
SOURCE_CODE_REVIEW.md  cómo reconstruir el paquete, en inglés, para la revisión de Mozilla
```

Lo previsto y aún sin crear: `lib/download/direct.ts` (descarga sin ayudante).

## El gesto Alt + doble clic

- El content script escucha `dblclick` en fase de captura, en todos los frames. Solo actúa si hay Alt, el evento es **de confianza** (`isTrusted`) y hay un `<video>` bajo el puntero. Entonces lo anula, para que el reproductor no ponga pantalla completa. En cualquier otro caso no toca el evento.
- `isTrusted` no es un detalle: sin él, una página podría fabricar el gesto con `dispatchEvent` y lanzar descargas sin que el usuario haga nada.
- El mensaje `gesture` no lleva ninguna URL que descargar. El background elige entre los candidatos que ya conocía (`pickQuick` en `lib/download/router.ts`): el que coincide con el `src` del vídeo, la página si es una plataforma conocida, el reproductor incrustado donde fue el clic, o el único stream de ese frame. Si hay varios y ninguna pista, no adivina: pide elegir en el popup.
- El progreso se manda al frame principal (`toast`) y se pinta en un shadow root cerrado. El aspecto va por CSSOM, sin `<style>`, para que funcione en páginas con política de contenido estricta. El aviso enseña el nombre del archivo, nunca la ruta de la carpeta personal: está dentro de una página ajena.
- Límite conocido: si el vídeo está a pantalla completa dentro de un iframe de otro dominio, el aviso queda tapado. La descarga se hace igual y se ve en el popup.

## Seguridad

Se hizo una auditoría estática (OWASP Top 10:2025) y se corrigió lo que salió. Lo que hay que saber para no deshacerlo:

- **La página es el adversario.** Ella decide qué URLs aparecen como "vídeo", en el DOM y en la red. Por eso existen los límites de las reglas 2 y 6: sin ellos, una web cualquiera podía hacer que la extensión pidiera por su cuenta una URL de otro sitio con la sesión del usuario, o tantear su red local. `test/fixtures/hostile.html` lo intenta y `download.mjs` comprueba que no lo consigue.
- **"Mismo sitio" es una aproximación.** El navegador no ofrece la lista pública de sufijos a las extensiones, así que `siteOf` usa una lista corta de alojamientos compartidos (`github.io`, `b-cdn.net`…) y de segundos niveles de país. Un sufijo compartido que falte se trata como un solo sitio, que es el fallo permisivo: amplía la lista si aparece uno.
- **Sandbox**: ver regla 8. El ayudante comprueba al arrancar que bubblewrap funciona y lo dice en `pong.sandbox`.
- **Nombres de archivo**: dos descargas simultáneas no pueden elegir el mismo (`reserve_stem`), y un nombre no puede empezar por guion.
- **Restos**: si un ayudante muere sin limpiar, el siguiente borra sus carpetas de cookies al arrancar (`purge_stale`) y sus zonas de trabajo (`purge_work`).
- **Documentos**: la página decide qué enlaces hay, así que nada de lo que diga se cree sin más. El formato sale de la dirección o de las cabeceras, nunca del texto del enlace; el ayudante sigue las redirecciones a mano, validando cada salto y repartiendo las cookies por sitio en cada uno, y solo guarda el archivo si empieza como uno de ese tipo (`looks_like`): una página de inicio de sesión con nombre `.pdf` se rechaza con un mensaje claro. No hay formatos con macros ni comprimidos. Un documento que la página solo declara y que apunta a la red local desde una página que no lo es no se descarga (`launchDoc`). `test/fixtures/docs-hostile.html` comprueba que un documento de otro sitio viaja sin la sesión que el usuario tiene allí.
- **Carpeta de destino**: es la única orden que cambia dónde escribe el ayudante, y por eso solo se acepta de las páginas de la extensión, nunca de un content script. El texto del enlace de un documento es su nombre de archivo, saneado como cualquier otro; no elige carpeta.

Sin resolver o sin comprobar:

- Cookies visibles en la línea de comandos de `ffmpeg` cuando `yt-dlp` delega (regla 2). El sandbox no lo evita.
- Dependencias: no se ha pasado `npm audit` (es un escáner en red; pide permiso al usuario antes). Todas son de desarrollo; el paquete final solo lleva código propio.
- La auditoría fue estática, más las pruebas de integración. No es una prueba de penetración.

## Publicación en Firefox

El destino es el catálogo de addons.mozilla.org (complemento listado, solo escritorio). Los pasos y los textos de la ficha están en `docs/amo/envio.md`; la política de privacidad y las notas para la revisión, en `docs/amo/`. Los requisitos se comprobaron en la documentación de Mozilla el 3 de diciembre de 2026.

Lo que hay que saber para no romperlo:

- **Pasar datos al ayudante cuenta como transmitirlos.** Las políticas de Mozilla se aplican también a lo que se envía a un programa nativo, aunque no salga del equipo. Por eso el manifest declara `data_collection_permissions: ['browsingActivity', 'websiteContent']` y no `none`: la página y el vídeo son direcciones que se visitan, y las cookies y cabeceras son contenido del sitio. Firefox lo enseña al instalar. Si cambia lo que recibe el ayudante (`HostRequest` en `lib/types.ts`), revisa a la vez esa lista, `docs/amo/privacidad.md` y la descripción de la ficha: las tres tienen que decir lo mismo. En la 0.2.0 se añadió lo que elige el usuario (solo audio, contenedor, idiomas de subtítulos): no es dato de ningún sitio, así que la lista no cambió, pero los textos sí lo mencionan.
- **El paquete de fuentes no mira `.gitignore`.** `wxt zip -b firefox` mete todo lo que no sea oculto; sin `zip.excludeSources` (en `wxt.config.ts`) se llevaba `key.pem`, la clave privada de Chromium. Lista el zip antes de subirlo.
- **El build tiene que salir idéntico en otra máquina.** Mozilla lo reconstruye desde las fuentes y lo compara. Va sin minificar y con `attachDebugInfo: 'none'`: sin eso, el empaquetador deja un comentario con la ruta absoluta de la carpeta del proyecto, que cambia en cada equipo y además delata al usuario. Se comprueba extrayendo el zip de fuentes en otra carpeta, con `npm ci && npm run zip`, y comparando los dos paquetes.
- **Solo escritorio.** No se declara `gecko_android` (sin mensajería nativa no funciona) y al subirlo se marca solo Firefox. El validador da por eso un aviso, `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`, que es esperable; errores no debe dar ninguno.
- **`SOURCE_CODE_REVIEW.md` va en inglés** y lleva las versiones de Node y npm con las que se compiló. Actualízalas si cambian.
- Quien instale desde el catálogo no tiene la carpeta del proyecto. Por eso el aviso de "falta el ayudante" dice de dónde descargarlo y enlaza al repositorio. La dirección está en un solo sitio del código, `PROJECT_URL` en `lib/hints.ts` (la usan el popup, las opciones, el panel de seguridad y el error de una descarga), y repetida en `homepage_url` de `wxt.config.ts`, en el README, en `scripts/package-helper.py` y en `docs/amo/`: si cambia, cámbiala en todos.
- **Los otros navegadores no tienen tienda todavía.** Para Chrome, Brave, Edge, Vivaldi y Chromium la extensión se reparte como zip en las publicaciones de GitHub y se carga "descomprimida" en modo de desarrollador; lleva la `key` fija, así que su ID es el que el ayudante autoriza. Publicarla en la tienda de Chrome sería cosa del usuario (cuenta de desarrollador de pago).
- **Una publicación de GitHub lleva tres paquetes**: `offloader-<versión>-firefox.zip`, `offloader-<versión>-chrome.zip` y `offloader-helper-<versión>.zip` (`npm run zip`, `zip:chromium`, `zip:helper`). El del ayudante conserva la carpeta `host/`, porque los avisos de la extensión dicen "ejecuta host/install.sh".

## Diseño

El usuario descartó un primer diseño oscuro y llamativo (degradados, letra monoespaciada, brillos) y pidió algo **en la línea de Wappalyzer: limpio, claro y plano**. Eso es una referencia de estilo, no de marca: no se copian su color, su logo ni su maquetación. Mantén esta dirección al añadir cosas.

- **Cabecera** de un solo color, el verde azulado de la marca (`--brand`), con el símbolo, el nombre y el interruptor de encendido. Apagado, la cabecera se queda gris.
- **Pestañas** bajo la cabecera: Vídeos, Documentos, Descargas y Seguridad, con contador. Son cuatro en 380 px: caben justas incluso con contador de dos cifras en todas, así que no les subas la letra ni el relleno sin mirar una captura. Al aceptar una descarga de vídeo se pasa a Descargas; al bajar documentos se sigue en su pestaña, que dice en cada fila cómo va.
- **Filas de documentos compactas**: icono, nombre con su etiqueta (PDF, PPTX) y una sola línea de datos, con el botón a la derecha en la misma fila. Lo ya guardado dice «Guardado» y deja su botón en segundo plano, para que se vea de un vistazo lo que falta.
- **Barra de carpeta** entre la lista y el pie: los dos últimos tramos de la ruta (si no cabe, se recorta el de arriba, no el nombre de la carpeta), el espacio libre y «Cambiar». En una página ajena nunca se enseña la ruta: esto vive solo en el popup y las opciones.
- **Listas sencillas**, una fila por elemento separada por una línea, con un icono cuadrado del color de su tipo (stream, DASH, archivo, incrustado). Nada de tarjetas con sombra ni degradados.
- **El color se reserva** para la cabecera, la acción principal y los estados (correcto, aviso). El resto es texto sobre blanco o gris muy claro.
- **Calidades como teclas** pequeñas, no como desplegable; "Audio" es una tecla más de la fila. El botón de descargar tiene ancho fijo, el de "Descargar audio", para que al marcar "Audio" no recoloque las teclas. La **página de opciones** usa las mismas teclas y la misma hoja de estilos del popup (`options/style.css` solo añade la maquetación). **Seguridad** como lista de comprobación, que sale de `securityPosture` y refleja estado real: no añadas una línea que no se pueda comprobar.
- Fuente del sistema, sin fuentes web. Tema claro y oscuro según el sistema, con las mismas variables (`:root` en `popup/style.css`). Respeta `prefers-reduced-motion`.
- Icono: el símbolo de encendido con su trazo convertido en flecha de descarga, en blanco sobre el color de la marca (`assets/icon.svg`); apagado, la misma forma en gris (`assets/icon-off.svg`).
- Dos trampas ya pisadas: la tipografía va en `body` además de `:root`, porque Chromium le aplica al `body` de las páginas de extensión su propia regla (75 % de tamaño); y `[hidden]` lleva `display: none !important`, porque varias reglas fijan `display`.

La lógica vive en `lib/` como funciones puras y testeables; `entrypoints/` solo conecta eventos del navegador con esa lógica. Los mensajes entre contextos se tipan en `lib/types.ts`.

Cómo se comporta la detección:

- Un candidato se identifica por tipo + URL sin fragmento. Lo visto por red manda sobre lo visto en el DOM.
- Una lista maestra HLS absorbe sus listas hijas: en el popup queda un solo vídeo con sus calidades.
- Al cambiar la URL de la pestaña (navegación normal o `pushState` de una SPA) la lista se vacía y los content scripts vuelven a declarar lo que tienen.
- DRM se detecta por dos vías independientes: el evento `encrypted` / `mediaKeys` en la página, y las marcas del manifiesto.
- Límite conocido: el content script no ve un `<video>` dentro de shadow DOM. Sus peticiones de red sí se detectan, y la inspección bajo demanda sí lo encuentra.
- **Solo se ven las peticiones hechas con la extensión ya cargada.** Si la pestaña estaba abierta de antes, el reproductor ya pidió el manifiesto y no queda nada que detectar hasta recargar. Es la causa más probable de "no detecta nada".

Cuando la lista sale vacía, el popup no se queda callado:

- Al abrirse inspecciona todos los frames con `scripting.executeScript` (`deepscan.ts`) y comprueba el permiso de sitios. Según lo que encuentre, `hints.ts` elige el aviso: falta permiso (con botón para darlo), página que no se deja leer, hay vídeo pero no se vio su origen (recargar), o no hay vídeo a la vista.
- El background lleva un recuento de las peticiones de cada pestaña agrupadas por host, tipo, content-type y extensión (`tally` en `background.ts`, `addSeen` en `state.ts`). Va al diagnóstico y sirve para entender un reproductor que no encaja en ningún patrón.
- `deepScan` se serializa y se ejecuta en la página: tiene que ser autosuficiente, sin imports ni nada del módulo.

## Comandos

Funcionan hoy:

```bash
npm run dev            # abre Firefox con la extensión cargada y recarga en caliente
npm run dev:chromium   # lo mismo en Chromium
npm run build          # los dos builds: .output/firefox-mv3/ y .output/chrome-mv3/
npm run build:firefox  # solo Firefox
npm run build:chromium # solo Chromium
npm run compile        # comprobación de tipos (tsc --noEmit)
npm run zip            # paquete de Firefox y paquete de fuentes para Mozilla, en .output/
npm run zip:chromium   # paquete para los navegadores basados en Chromium
npm run zip:helper     # paquete del ayudante con sus instaladores (scripts/package-helper.py)
npx web-ext lint -s .output/firefox-mv3 --no-config-discovery   # el validador de Mozilla, sobre el build
npm test               # unitarias (vitest, test/unit/)
npm run test:host      # ayudante, instalador y descargas de extremo a extremo (unittest sobre host/test_*.py)
scripts/make-fixtures.sh            # genera los vídeos de prueba con ffmpeg (una vez; repetir si faltan)
npm run test:integration            # compila y prueba detección y descargas en Firefox y Chromium headless
node test/integration/detect.mjs firefox     # solo detección, un navegador (necesita un build previo)
node test/integration/download.mjs firefox   # solo descargas, un navegador
node scripts/serve-fixtures.mjs     # sirve test/fixtures/ en http://127.0.0.1:8787 para probar a mano
host/install.sh        # instala el ayudante para el usuario actual (no necesita root); en Windows, host\install.bat
host/install.sh --list # qué navegadores conoce y cuáles ve; --all, --browser NOMBRE, --link, --dest, --python
host/uninstall.sh      # lo quita; no borra la configuración ni los vídeos
python3 host/offloader_host.py --check   # qué encuentra el ayudante en este equipo
```

`host/install.py` (los `.sh` y `.bat` son atajos suyos) hace tres cosas, todas en la carpeta personal:

1. **Copia** `offloader_host.py` a la carpeta de datos del usuario (`~/.local/share/offloader`, `~/Library/Application Support/Offloader`, `%LOCALAPPDATA%\Offloader`) y escribe a su lado un **lanzador** que lo arranca con la ruta absoluta del Python que ejecutó el instalador y `-I`. Así el registro no depende de la carpeta descargada ni del `PATH` del navegador.
2. **Registra** ese lanzador en cada navegador detectado (`BROWSERS` en `install.py`): un JSON en su carpeta de `NativeMessagingHosts` y, en Windows, una clave en `HKCU` que apunta a ese JSON. En Windows se registran todos; si en Linux o macOS no detecta ninguno, Firefox.
3. Crea la **configuración** si no existe (carpeta de destino y rutas de `yt-dlp` y `ffmpeg`), y termina ejecutando el ayudante con `--check` para decir qué falta.

`--link` es para desarrollo: no copia nada, deja el registro apuntando a esta carpeta y es lo único que toca `.dev-profile/`. **El ayudante del usuario está instalado así desde la 0.1.0**: su registro apunta a `host/offloader_host.py` de esta carpeta, que por eso conserva el permiso de ejecución y el `#!`. **Instalarlo es cosa del usuario**: no lo ejecutes por tu cuenta en su equipo. Las pruebas lo instalan en una carpeta personal desechable con `--dest`, `--firefox-dir` y `--chromium-dir`; con esas opciones solo se tocan esas carpetas. Ojo: el `HOME` falso no basta para aislar una prueba del instalador, porque `.dev-profile/` sale de la carpeta del código, no de `HOME`.

Sin comprobar: la carpeta de LibreWolf en Linux (`~/.librewolf/native-messaging-hosts`) y sus claves en Windows, y los navegadores en Flatpak o Snap.

`npm run dev` usa perfiles persistentes e ignorados por git (`.dev-profile-firefox/`, `.dev-profile/`): las sesiones iniciadas ahí se conservan entre arranques. El de Firefox tiene que ser una ruta absoluta a una carpeta existente, por eso `predev` la crea y `wxt.config.ts` la resuelve.

**Probar en el Firefox del usuario** (con sus sesiones ya iniciadas): `npm run build:firefox`, abrir `about:debugging#/runtime/this-firefox`, "Cargar complemento temporal…" y elegir `.output/firefox-mv3/manifest.json`. Se quita al cerrar Firefox.

Sobre la prueba de integración:

- Crea un perfil desechable en el directorio temporal del sistema; `OFFLOADER_TEST_TMP` lo cambia. No uses `TMPDIR` para eso: Chromium crea ahí un socket y no arranca si la ruta es larga.
- `SCREENSHOT_DIR=<carpeta>` guarda capturas del popup y `OFFLOADER_TEST_SCHEME=dark|light` fija el tema con el que se pinta. El popup acepta `?tab=<id>` para abrirse como página normal apuntando a otra pestaña.
- `OFFLOADER_TMP=<carpeta>` cambia dónde guarda el ayudante las cookies de una descarga. Las pruebas lo usan para mirar solo lo que dejan ellas, no una descarga real que esté en marcha.
- Chromium se maneja por CDP. Firefox por Marionette, con `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`: sin eso Firefox 161 no deja abrir páginas `moz-extension://` desde la automatización, y hay que abrirlas desde el contexto privilegiado (`gBrowser.addTab`). El UUID interno de la extensión se fija con la preferencia `extensions.webextensions.uuids`.
- `download.mjs` arranca cada navegador con un `HOME` falso y registra ahí el ayudante: no toca la instalación real ni depende de ella. Comprueba los archivos descargados con `ffprobe`.
- El servidor de pruebas tiene dos prefijos: `/private/…` exige la cookie de sesión de prueba y `/slow/…` sirve despacio, para poder cancelar a medias.
- El caso AES-128 se adapta al equipo: con `pycryptodomex` comprueba que la clase se descifra; sin él, que el popup lo avisa. En este equipo está instalado, así que se comprueba el descifrado.
- La página hostil (`hostile.html`) usa el mismo servidor visto como dos sitios, `127.0.0.1` y `localhost`, y el servidor apunta qué peticiones traían la cookie de sesión.

## ID de la extensión

Los dos IDs son fijos y son los que el ayudante autorizará. No los cambies.

- **Firefox**: `offloader@offloader.local`, declarado en `gecko.id`. El ayudante lo autoriza en `allowed_extensions`.
- **Chromium**: `okcdcncjnldkeeendajakbbhladbbghg`, que sale de la clave pública `key`. El ayudante lo autoriza en `allowed_origins`. La privada está en `key.pem` (ignorada por git) y solo haría falta para empaquetar un `.crx`.

## Convenciones

- **Stack**: WXT 0.21, TypeScript estricto, npm. UI del popup y opciones sin framework.
- **Imports explícitos**: `browser` desde `wxt/browser`, `defineBackground` desde `wxt/utils/define-background`, etc. No uses los auto-imports de WXT, para que `lib/` se pueda testear sin su plugin.
- **Ayudante**: Python 3 solo con librería estándar. `yt-dlp` se usa como subproceso, no como módulo.
- **Dependencias**: las mínimas. Antes de añadir una, comprueba si la plataforma ya lo resuelve.
- **Errores**: todo fallo llega al usuario con un mensaje claro en el popup o en el aviso (ayudante no instalado, DRM, 403, sin candidatos). Nada de fallos silenciosos.
- **Git**: no hagas commits salvo que se pidan.

## Verificación

Antes de dar algo por hecho, pasa las cuatro:

```bash
npm run compile && npm test && npm run test:host && npm run test:integration
```

- **Unitarias** (`npm test`): clasificador, manifiestos (variantes, cifrado, DRM, idiomas del audio), iframes, estado por pestaña, documentos (tipos, visores, nombres, listas separadas), nombres de archivo, cookies, lista de descargas y cola, diagnóstico, y las reglas de origen de `lib/security/`.
- **Ayudante** (`npm run test:host`): tres archivos. `test_host.py`: framing, validación, cookies en formato Netscape, argumentos de `yt-dlp` (audio, contenedor, subtítulos), progreso por partes, nombres, rutas de cada sistema, carpeta privada y sandbox (también con bubblewrap de verdad y un `yt-dlp` en la carpeta personal). `test_install.py`: el instalador en una carpeta personal desechable. `test_host.py` cubre además la carpeta (validación por sistema, recientes, configuración), los documentos (contra un servidor local: sesión, redirecciones, página en vez de documento, y que aislado no deja nada fuera de su zona de trabajo), la cola, el diálogo de carpetas (órdenes por sistema, diálogos de mentira) y el portal (un servicio falso en un bus D-Bus privado; se salta si falta `gi` o `dbus-run-session`). `test_e2e.py`: instala, arranca el lanzador como lo haría un navegador y descarga de verdad de un servidor local (MP4, HLS, AES-128, DASH, MP3, M4A, MKV, cookies, cancelar, PDF, presentación con sesión, cambio de carpeta, pista de audio por idioma, cola). Se salta si faltan `yt-dlp` o `ffmpeg`, salvo con `OFFLOADER_REQUIRE_E2E=1`.
- **Integración** (`npm run test:integration`): en Firefox y Chromium, contra el servidor de pruebas. Detección (también de documentos, de un PDF abierto en la pestaña y de los idiomas de una película), popup, apagar y encender, descargas reales comprobadas con `ffprobe`, solo audio, documentos (con sesión, sin extensión, página en vez de documento, «Descargar todos» con cola), idioma del audio, carpeta de destino (ruta escrita, rutas rechazadas, diálogo de mentira, recientes, desde el popup), página de opciones, atajo desactivado, cancelación, falta de ayudante, ayudantes de la 0.1.0 y la 0.2.0 y las páginas hostiles. `detect.mjs` también corre con una carpeta personal desechable: sin ella, en Firefox veía el ayudante de verdad.
- **Otros sistemas** (GitHub Actions, `.github/workflows/ci.yml`): las tres baterías del ayudante en Ubuntu, macOS y Windows (en Windows también el registro, con `OFFLOADER_TEST_REGISTRY=1`), el ayudante con el Python que trae macOS de serie (3.9.6, en `/usr/bin/python3`), y la extensión con Node 24 y 26. Es la única prueba que hay de macOS y Windows: tras tocar `host/`, sube la rama y mira que pase. El 4 de diciembre de 2026 pasó entero con la 0.2.0, y el 6 de diciembre con la 0.3.0.
- En macOS `/etc`, `/tmp` y `/var` son enlaces a `/private/…`: una prueba que resuelve un enlace en el disco de verdad no puede simular Linux con ellos (usa `/usr`).
- Lo que enseñó la primera pasada en Windows, para no repetirlo en pruebas nuevas: los nombres de archivo no distinguen mayúsculas (`shutil.which` devuelve `.EXE`; compara con `os.path.normcase`), y `Path` es la ruta del sistema donde corre la prueba (para simular otro sistema usa `PurePosixPath` o `PureWindowsPath`).
- En los agentes de Ubuntu bubblewrap solo funciona tras `sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`; el flujo lo hace. En un Ubuntu de escritorio reciente puede pasar lo mismo: el ayudante lo detecta, descarga sin aislar y el popup lo avisa.
- Al cambiar el aspecto del popup, mira las capturas (`SCREENSHOT_DIR`, `OFFLOADER_TEST_SCHEME=dark`): las pruebas no ven un texto diminuto ni un botón invisible.
- **Nunca pulses «Abrir carpeta» ni la ruta de la barra en una prueba**: abren el gestor de archivos de verdad en el escritorio del usuario. Y cualquier prueba que arranque el ayudante tiene que llevar `OFFLOADER_PICKER=zenity` con el `zenity` de mentira (`fakeHome` en `download.mjs`), o «Cambiar» abriría un diálogo real.
- `scripts/make-fixtures.sh` borra y regenera `test/fixtures/media/`. Tras la 0.3.0 hay que ejecutarlo una vez: añade `multi/` (película con dos pistas de audio) y `docs/` (documentos de mentira).
- El gesto se prueba con clics de verdad (`page.doubleClick` del arnés: CDP en Chromium, acciones de WebDriver en Firefox). Un clic fabricado con `dispatchEvent` no sirve para probarlo, y eso mismo es lo que se comprueba que Offloader ignora.
- **Prueba real**: la hace el usuario con su sesión (una clase de un curso, una grabación, un vídeo público de YouTube). No se piden ni se introducen sus credenciales.

## Entorno

Linux (Omarchy). Firefox 161 (`/usr/bin/firefox`, perfiles en `~/.config/mozilla/firefox/`) y Chromium 158. Node 26 + npm, `yt-dlp` 2026.11.23 y `ffmpeg` 9 en `/usr/bin`, Python 3.14, bubblewrap 0.13 y `python-pycryptodomex` instalados. El usuario ya ejecutó `host/install.sh`: el ayudante está registrado de verdad y los vídeos van a `~/Videos/Offloader`.

Los iconos se regeneran así cuando cambie un SVG:

```bash
for s in 16 32 48 96 128; do rsvg-convert -w $s -h $s assets/icon.svg -o public/icon/$s.png; done
for s in 16 32 48; do rsvg-convert -w $s -h $s assets/icon-off.svg -o public/icon-off/$s.png; done
```

Dónde va el ayudante, comprobado en este equipo con un `HOME` de prueba:

- **Firefox** lee los hosts del usuario de `~/.mozilla/native-messaging-hosts/`, aunque guarde el perfil en `~/.config/mozilla/`. No los busca en `~/.config/mozilla/native-messaging-hosts/`. Crear `~/.mozilla` solo con esa carpeta no le hace mover el perfil.
- **Chromium** los lee de `<perfil>/NativeMessagingHosts/`, que para el perfil normal es `~/.config/chromium/NativeMessagingHosts/`.
- Firefox le pasa al ayudante la ruta del manifiesto y el ID de la extensión como argumentos; Chromium, el origen `chrome-extension://…/`. El ayudante sale si quien llama no es Offloader.

## Pendiente de confirmar

- **Versiones nuevas en el catálogo de Firefox**: la 0.1.0 está aprobada; la 0.2.0 y la 0.3.0 no se han enviado. Con Node 24 en Ubuntu (x64) la extensión compila y pasa el validador en GitHub, pero no se ha comparado byte a byte con el paquete de este equipo, ni se ha probado en ARM64, que es el entorno por defecto de la revisión. Si la revisión pide cambios o hay una versión nueva, sube antes el número en `package.json`: Mozilla no acepta dos veces el mismo.
- **Descarga real desde YouTube y desde un reproductor incrustado**: no está probada. Con YouTube solo se comprobó que `yt-dlp` extrae un vídeo público sin descargarlo; los incrustados (Vimeo, Bunny…) se reconocen por patrón de URL y nunca se han descargado de verdad. La prueba de integración cubre la descarga por dirección con el extractor genérico, sobre el servidor local.
- **macOS y Windows en un navegador de verdad**: nadie ha cargado la extensión ahí. Lo probado es el ayudante (instalación, registro, lanzador, descargas) en los agentes de GitHub.
- **Subtítulos**: la orden está probada, y que pedirlos donde no los hay no rompe la descarga; no se ha descargado ningún vídeo que los tenga.
- **0.3.0 en macOS y Windows**: pasa en GitHub Actions. Del diálogo de carpetas en esos sistemas solo está probado que la orden se construye bien, no que se abra; en Linux se abrió de verdad el del portal en este equipo.
- **Google Slides, Docs y Sheets**: las direcciones de exportación se derivan de la dirección del documento y eso está probado; nadie ha descargado uno de verdad con una cuenta.
- **Documentos en una plataforma real**: probado contra el servidor local. Falta la prueba del usuario con el material de un curso.
- **Películas**: lo probado es un HLS de prueba con dos pistas de audio. Las plataformas de suscripción llevan DRM y no se descargan; eso no va a cambiar (regla 1).

Ya confirmado: Chromium 158 acepta `--load-extension` en modo `--headless=new`, y el popup se puede abrir e inspeccionar por el protocolo de depuración (`--remote-debugging-port`). Las pruebas de integración se pueden automatizar así, sin Playwright.
