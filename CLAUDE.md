# Offloader

Extensión de navegador (Manifest V3) para descargar el vídeo que se está viendo y tenerlo offline. Herramienta de uso personal, para contenido al que el usuario ya tiene acceso.

**El usuario usa Firefox**: es el navegador principal y el que hay que probar primero. Chromium se mantiene porque comparte todo el código y cuesta poco.

Primer objetivo: las clases de cursos en línea. Después: clases grabadas (Zoom, Loom, Drive), YouTube y redes.

**El proyecto es público.** En código, pruebas, documentación, ficha y mensajes de commit no se nombra ninguna plataforma de cursos concreta ni se copian sus rutas: se describe lo que Offloader sabe hacer y se usan dominios de ejemplo (`academia.test`).

Idioma: conversación, documentación y textos de la UI en español. Identificadores de código en inglés.

## Estado

La extensión **detecta** vídeos y los **descarga** desde el popup a través del ayudante local: HLS, DASH y archivos directos, con calidad a elegir, progreso y cancelación. Tiene **interruptor de apagar y encender**, el ayudante corre `yt-dlp` **aislado en un sandbox**, y el popup tiene identidad visual propia con un panel de seguridad. El usuario ya ha descargado con ella una clase real de un curso. Al cerrar cada etapa, actualiza esta sección y la de comandos para que describan lo que existe de verdad.

- [x] Etapa 1 — Esqueleto WXT + TypeScript, manifest, ID fijo, popup vacío, `git init`
- [x] Etapa 2 — Detección por red y en página, iframes incrustados, DRM, popup con lista y diagnóstico
- [x] **Punto de control** — diagnóstico real de una plataforma de cursos (ver "El caso de referencia")
- [x] Etapa 4 — Ayudante local y descarga de HLS, DASH y archivos directos
- [x] **Prueba real** — el usuario descargó una clase real (HLS con AES-128) tras instalar el ayudante y `python-pycryptodomex`
- [x] **Endurecimiento** — auditoría de seguridad y sus correcciones, sandbox, interruptor de encendido y rediseño (ver "Seguridad" y "Diseño")
- [ ] Etapa 3 — Descarga directa con `chrome.downloads` cuando no hay ayudante. Con ayudante ya funciona; esto solo cubre el caso de no tenerlo
- [x] Etapa 5 — Reproductores incrustados y descarga por la dirección de la página (YouTube, Vimeo, Loom, Zoom, Drive…)
- [x] Etapa 6 — Gesto Alt + doble clic y aviso en la página
- [ ] Etapa 7 — Acabado: opciones, historial. El aviso de DRM y el README ya existen
- [ ] **Publicación en addons.mozilla.org** — el usuario decidió publicarla en el catálogo de Firefox. Paquetes, fuentes, ficha y textos están preparados (ver "Publicación en Firefox"). Licencia: MIT (`LICENSE`). Repositorio público: <https://github.com/naelserin1/offloader>. Falta el correo de soporte, que pone él en el formulario. El envío lo hace él con su cuenta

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
2. **Las cookies no salen del equipo, y van acotadas.** Solo al descargar, y solo de la extensión al ayudante. Las de la página que el usuario está viendo van enteras; las de la URL del vídeo van enteras solo si es del mismo sitio que la página, y si es de otro sitio solo las que ese sitio marcó `SameSite=None` (`lib/cookies.ts`, `lib/security/origin.ts`). El ayudante las guarda `0600` en la carpeta de ejecución del usuario, que es memoria, y **las borra antes de avisar de que la descarga terminó**. Nunca se escriben en logs, en el historial ni en el diagnóstico. Un caso a vigilar: cuando `yt-dlp` delega una descarga en `ffmpeg`, le pasa las cookies por línea de comandos, visibles para otros procesos. Para AES-128 sin `pycryptodomex` el ayudante corta la descarga antes de que ocurra; en otros casos de delegación (directos en vivo) sigue pudiendo pasar.
3. **El ayudante no usa shell.** `subprocess` con lista de argumentos y `--` antes de la URL. Nada de `shell=True` ni de interpolar cadenas en comandos.
4. **Validar todo lo que llega al ayudante.** Solo URLs `http(s)`, nombre de archivo saneado, salida siempre dentro de la carpeta configurada. El manifiesto del host limita `allowed_origins` al ID de Offloader.
5. **`webRequest` es solo de observación.** No se bloquean ni modifican peticiones.
6. **Sin telemetría, y lo que se pide por cuenta propia va acotado.** Lo único que la extensión pide sin que el usuario pulse nada es releer un manifiesto HLS/DASH y, si es una lista maestra, su primera variante: de ahí salen las calidades, el cifrado y el DRM (`inspect` y `guardedFetch` en `entrypoints/background.ts`). Como la URL la elige la página, hay cuatro límites que no se quitan: solo manifiestos **vistos en la red** (nunca uno que la página solo declara en el DOM); con la sesión del usuario solo si es del **mismo sitio** que la página; **nunca a la red local** desde una página que no lo es; y **sin seguir redirecciones**. Todo lo demás son descargas que pide el usuario.
7. **El diagnóstico no filtra nada.** Lo que copia el botón pasa por `redactUrl`: sin query, sin fragmento y sin tramos de ruta que parezcan identificadores. Del recuento de peticiones y de los frames solo salen host, tipo de contenido y extensión, nunca rutas. Nunca cookies ni cabeceras de sesión.
8. **`yt-dlp` y `ffmpeg` corren aislados.** Leen vídeo que viene de Internet, así que el ayudante los lanza dentro de bubblewrap (`sandbox_command` en `host/offloader_host.py`): sistema en solo lectura, sin ver la carpeta personal ni la de ejecución, y escritura solo en la carpeta de destino. No lo debilites para "arreglar" una descarga; si algo falla dentro, entiende por qué. Sin bubblewrap se descarga sin aislar y el popup lo avisa.
9. **Apagado es apagado.** Con el interruptor en off no se observa la red (se quitan los listeners), no se escanea ninguna página, no se guarda nada y se borra lo que se había visto. El background es quien manda: descarta lo que le llegue aunque un content script antiguo siga hablando.
10. **Mínimo privilegio en el manifest.** Solo los permisos que usa el código, política de contenido estricta en producción (sin scripts ni estilos en línea, sin `eval`) y `incognito: not_allowed`. Un permiso nuevo entra cuando hay código que lo necesita, no antes.

## Cómo se usa

- **Alt + doble clic sobre el vídeo**: descarga con la calidad por defecto. Un aviso en la esquina de la página muestra el progreso y dónde quedó el archivo. El doble clic sin Alt no se toca (sigue siendo pantalla completa).
- **Icono de Offloader**: popup con los vídeos detectados en la pestaña, selector de calidad, descargas en curso, cancelar y abrir carpeta.
- Destino: `~/Videos/Offloader/` (configurable), con el título de la clase como nombre.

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

Los cursos suelen incrustar el vídeo en un iframe de otro dominio: el content script corre en todos los frames y la URL del iframe se pasa a `yt-dlp` con la página del curso como `Referer`.

Sobre la descarga por dirección:

- El candidato `page` sale de la URL de la pestaña (`withPageCandidate`), no de nada que diga la página. Su `source` es `page`, para que un escaneo del DOM no lo borre.
- Para páginas e incrustados no se conocen las calidades de antemano: el popup ofrece topes fijos (1080p, 720p, 480p) y `yt-dlp` coge la mejor que no pase del tope.
- **"Probar con la dirección de esta página"** (`download-page`) sirve para cualquier sitio: `yt-dlp` busca el vídeo en el HTML. La URL la lee el background de la pestaña; el popup no la manda.
- **Sesión por defecto** (`lib/download/session.ts`): con sesión todo lo que sale de la página que se está viendo (streams, archivos, incrustados); **sin sesión** la página de una plataforma pública como YouTube, porque el vídeo baja igual y usar la cuenta con una herramienta automática puede hacer que la plataforma la limite. Zoom y Drive van con sesión. En las filas `page` hay una casilla "Con mi sesión" para cambiarlo.
- **YouTube y el motor de JavaScript**: sin uno, `yt-dlp` funciona pero avisa de que puede ofrecer menos calidades. El ayudante busca `deno`, `node`… fuera de la carpeta personal (dentro del sandbox no existe) y lo dice en `pong.jsRuntime`; si no hay, el popup lo avisa en las filas de YouTube. En este equipo no hay: `node` está instalado con mise en la carpeta personal. Se arregla con `sudo pacman -S deno yt-dlp-ejs`.

**Estado**: candidatos en `storage.session`. El background es un service worker en Chromium y una página de eventos en Firefox; los dos se descargan cuando están ociosos, así que no guardes estado en variables globales. Historial y ajustes en `storage.local`.

**Diferencias entre navegadores**: están en `wxt.config.ts` (ID y manifest) y en `entrypoints/background.ts` (`extraHeaders` solo existe en Chromium; el origen de una petición es `initiator` en Chromium y `originUrl` en Firefox). Usa `import.meta.env.FIREFOX` para bifurcar y `browser` de `wxt/browser`, nunca `chrome.*` directo.

**Ayudante** (`host/offloader_host.py`): native messaging, JSON con prefijo de 4 bytes. Mensajes `ping`, `download`, `cancel`, `reveal`; eventos `pong`, `progress`, `done`, `cancelled`, `error` (tipos en `lib/types.ts`: `HostRequest`, `HostEvent`). Nombre del host: `com.offloader.host`. Lanza `yt-dlp` y traduce su salida a progreso. Sin ayudante instalado no se descarga nada todavía, y el popup explica cómo instalarlo.

Cómo va una descarga:

1. El popup pide `download` al background con el candidato, el nombre y la calidad. Solo se aceptan peticiones que vengan de una página de la propia extensión.
2. El background comprueba que el candidato existe, que no lleva DRM y que el ayudante responde; reúne las cookies de las URLs implicadas y se lo pasa todo al ayudante.
3. El ayudante valida, escribe las cookies en un temporal `0600`, lanza `yt-dlp` y va mandando `progress`. La carpeta de destino la decide su configuración (`~/.config/offloader/config.json`), nunca la extensión.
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
lib/
  types.ts             Candidate, TabState y los mensajes content ↔ background
  detect/classify.ts   URL + content-type → hls | dash | direct | ignorar
  detect/manifest.ts   parseHls / parseDash: calidades, listas hijas, DRM
  detect/drm.ts        sistemas DRM por UUID, cajas PSSH
  detect/embeds.ts     reproductores de terceros reconocidos por URL de iframe
  detect/pages.ts      plataformas cuya página sabe leer yt-dlp (YouTube, Vimeo, Zoom…)
  detect/state.ts      transformaciones puras de TabState
  detect/store.ts      TabState en storage.session, con cola por pestaña
  detect/deepscan.ts   inspección de un frame bajo demanda (la inyecta el popup)
  download/jobs.ts     transformaciones puras de la lista de descargas
  download/jobs-store.ts  esa lista en storage.session
  download/native.ts   puerto con el ayudante (NativeLink): ping, envío, cierre al quedar ocioso
  download/session.ts  si una descarga lleva la sesión del usuario cuando no se dice nada
  download/router.ts   qué vídeo baja el gesto Alt + doble clic (pickQuick)
  ui/toast.ts          el aviso que se pinta dentro de la página (shadow root cerrado, solo CSSOM)
  ui/toast-state.ts    qué dice ese aviso en cada momento
  security/origin.ts   mismo sitio, red local, qué se puede releer y con qué cookies
  security/posture.ts  los sellos del panel de seguridad, a partir del estado real
  settings.ts          ajustes en storage.local (el interruptor de encendido)
  cookies.ts           cookies que acompañan a una descarga, acotadas por sitio
  filename.ts          nombre propuesto a partir del título y la ruta de la página
  diagnostics.ts       redactUrl y texto del diagnóstico
  hints.ts             qué decir cuando la lista sale vacía o falta el descifrado
  format.ts            tamaños, calidades, velocidad, tiempo restante
host/
  offloader_host.py    el ayudante: valida, lanza yt-dlp, informa del progreso
  install.sh           registra el ayudante en Firefox y Chromium; crea la configuración
  uninstall.sh         quita el registro
  test_host.py         unittest del ayudante
scripts/               make-fixtures.sh · serve-fixtures.mjs
test/unit/             vitest sobre lib/
test/integration/      harness.mjs (Firefox por Marionette, Chromium por CDP) · detect.mjs · download.mjs
test/fixtures/         páginas de prueba; media/ se genera y no va a git
docs/amo/              envío a addons.mozilla.org: pasos y ficha, privacidad, notas de revisión
README.md              qué es, requisitos e instalación, para quien llega de fuera
SOURCE_CODE_REVIEW.md  cómo reconstruir el paquete, en inglés, para la revisión de Mozilla
```

Lo previsto y aún sin crear: `entrypoints/options/` y `lib/download/direct.ts` (descarga sin ayudante).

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
- **Restos**: si un ayudante muere sin limpiar, el siguiente borra sus carpetas de cookies al arrancar (`purge_stale`).

Sin resolver o sin comprobar:

- Cookies visibles en la línea de comandos de `ffmpeg` cuando `yt-dlp` delega (regla 2). El sandbox no lo evita.
- Dependencias: no se ha pasado `npm audit` (es un escáner en red; pide permiso al usuario antes). Todas son de desarrollo; el paquete final solo lleva código propio.
- La auditoría fue estática, más las pruebas de integración. No es una prueba de penetración.

## Publicación en Firefox

El destino es el catálogo de addons.mozilla.org (complemento listado, solo escritorio). Los pasos y los textos de la ficha están en `docs/amo/envio.md`; la política de privacidad y las notas para la revisión, en `docs/amo/`. Los requisitos se comprobaron en la documentación de Mozilla el 3 de diciembre de 2026.

Lo que hay que saber para no romperlo:

- **Pasar datos al ayudante cuenta como transmitirlos.** Las políticas de Mozilla se aplican también a lo que se envía a un programa nativo, aunque no salga del equipo. Por eso el manifest declara `data_collection_permissions: ['browsingActivity', 'websiteContent']` y no `none`: la página y el vídeo son direcciones que se visitan, y las cookies y cabeceras son contenido del sitio. Firefox lo enseña al instalar. Si cambia lo que recibe el ayudante (`HostRequest` en `lib/types.ts`), revisa a la vez esa lista, `docs/amo/privacidad.md` y la descripción de la ficha: las tres tienen que decir lo mismo.
- **El paquete de fuentes no mira `.gitignore`.** `wxt zip -b firefox` mete todo lo que no sea oculto; sin `zip.excludeSources` (en `wxt.config.ts`) se llevaba `key.pem`, la clave privada de Chromium. Lista el zip antes de subirlo.
- **El build tiene que salir idéntico en otra máquina.** Mozilla lo reconstruye desde las fuentes y lo compara. Va sin minificar y con `attachDebugInfo: 'none'`: sin eso, el empaquetador deja un comentario con la ruta absoluta de la carpeta del proyecto, que cambia en cada equipo y además delata al usuario. Se comprueba extrayendo el zip de fuentes en otra carpeta, con `npm ci && npm run zip`, y comparando los dos paquetes.
- **Solo escritorio.** No se declara `gecko_android` (sin mensajería nativa no funciona) y al subirlo se marca solo Firefox. El validador da por eso un aviso, `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`, que es esperable; errores no debe dar ninguno.
- **`SOURCE_CODE_REVIEW.md` va en inglés** y lleva las versiones de Node y npm con las que se compiló. Actualízalas si cambian.
- Quien instale desde el catálogo no tiene la carpeta del proyecto. Por eso el aviso de "falta el ayudante" dice de dónde descargarlo y enlaza al repositorio. La dirección está en un solo sitio del código, `PROJECT_URL` en `lib/hints.ts` (la usan el popup, el panel de seguridad y el error de una descarga), y repetida en `homepage_url` de `wxt.config.ts`, en el README y en `docs/amo/`: si cambia, cámbiala en todos. El ayudante y su instalador son solo para Linux, y la ficha lo dice.

## Diseño

El usuario descartó un primer diseño oscuro y llamativo (degradados, letra monoespaciada, brillos) y pidió algo **en la línea de Wappalyzer: limpio, claro y plano**. Eso es una referencia de estilo, no de marca: no se copian su color, su logo ni su maquetación. Mantén esta dirección al añadir cosas.

- **Cabecera** de un solo color, el verde azulado de la marca (`--brand`), con el símbolo, el nombre y el interruptor de encendido. Apagado, la cabecera se queda gris.
- **Pestañas** bajo la cabecera: Vídeos, Descargas y Seguridad, con contador. Al aceptar una descarga se pasa a Descargas.
- **Listas sencillas**, una fila por elemento separada por una línea, con un icono cuadrado del color de su tipo (stream, DASH, archivo, incrustado). Nada de tarjetas con sombra ni degradados.
- **El color se reserva** para la cabecera, la acción principal y los estados (correcto, aviso). El resto es texto sobre blanco o gris muy claro.
- **Calidades como teclas** pequeñas, no como desplegable. **Seguridad** como lista de comprobación, que sale de `securityPosture` y refleja estado real: no añadas una línea que no se pueda comprobar.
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
npx web-ext lint -s .output/firefox-mv3 --no-config-discovery   # el validador de Mozilla, sobre el build
npm test               # unitarias (vitest, test/unit/)
npm run test:host      # unitarias del ayudante (python -m unittest host/test_host.py)
scripts/make-fixtures.sh            # genera los vídeos de prueba con ffmpeg (una vez; repetir si faltan)
npm run test:integration            # compila y prueba detección y descargas en Firefox y Chromium headless
node test/integration/detect.mjs firefox     # solo detección, un navegador (necesita un build previo)
node test/integration/download.mjs firefox   # solo descargas, un navegador
node scripts/serve-fixtures.mjs     # sirve test/fixtures/ en http://127.0.0.1:8787 para probar a mano
host/install.sh        # registra el ayudante para el usuario actual (no necesita root)
host/uninstall.sh      # lo quita; no borra la configuración ni los vídeos
```

`host/install.sh` escribe tres cosas, todas en la carpeta personal: el manifiesto de Firefox en `~/.mozilla/native-messaging-hosts/`, el de Chromium en `~/.config/chromium/NativeMessagingHosts/` (y en `.dev-profile/` si existe) y la configuración en `~/.config/offloader/config.json` (carpeta de destino y rutas de `yt-dlp` y `ffmpeg`; si ya existe no la toca). **Instalarlo es cosa del usuario**: no lo ejecutes por tu cuenta en su equipo. Las pruebas lo instalan en una carpeta personal desechable con `--firefox-dir` / `--chromium-dir`.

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

- **Unitarias** (`npm test`): clasificador, manifiestos (variantes, cifrado, DRM), iframes, estado por pestaña, nombres de archivo, cookies, lista de descargas, diagnóstico, y las reglas de origen de `lib/security/`.
- **Ayudante** (`npm run test:host`): framing, validación, cookies en formato Netscape, argumentos de `yt-dlp`, progreso, nombres, carpeta privada y prefijo del sandbox.
- **Integración** (`npm run test:integration`): en Firefox y Chromium, contra el servidor de pruebas. Detección, popup, apagar y encender, descargas reales comprobadas con `ffprobe`, cancelación, falta de ayudante y la página hostil.
- Al cambiar el aspecto del popup, mira las capturas (`SCREENSHOT_DIR`, `OFFLOADER_TEST_SCHEME=dark`): las pruebas no ven un texto diminuto ni un botón invisible.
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

- **Publicación en el catálogo de Firefox**: decidida por el usuario, sin enviar todavía. El repositorio público ya existe y la licencia es MIT; falta el correo de soporte. No se ha probado a compilar con el entorno por defecto de la revisión (Ubuntu ARM64, Node 24); solo con el de este equipo.
- **Descarga real desde YouTube y desde un reproductor incrustado**: no está probada. Con YouTube solo se comprobó que `yt-dlp` extrae un vídeo público sin descargarlo; los incrustados (Vimeo, Bunny…) se reconocen por patrón de URL y nunca se han descargado de verdad. La prueba de integración cubre la descarga por dirección con el extractor genérico, sobre el servidor local.
- El progreso de un vídeo que baja en dos partes (vídeo y audio por separado, como en YouTube) recorre el porcentaje dos veces.

Ya confirmado: Chromium 158 acepta `--load-extension` en modo `--headless=new`, y el popup se puede abrir e inspeccionar por el protocolo de depuración (`--remote-debugging-port`). Las pruebas de integración se pueden automatizar así, sin Playwright.
