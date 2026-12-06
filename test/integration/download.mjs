// Prueba de integración de las descargas: extensión + ayudante local + yt-dlp,
// en Firefox y Chromium headless, contra el servidor de test/fixtures.
//
// El ayudante se registra en una carpeta personal desechable (HOME falso), así
// que la prueba no toca la instalación real ni depende de ella.
//
//   npm run test:integration                    detección y descargas, los dos navegadores
//   node test/integration/download.mjs firefox  solo descargas en uno (necesita "npm run build")
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../scripts/serve-fixtures.mjs';
import { LAUNCHERS, checker, poll } from './harness.mjs';

const fixture = fileURLToPath(new URL('../fixtures/media/hls-aes/index.m3u8', import.meta.url));
if (!existsSync(fixture)) {
  console.error('Faltan los vídeos de prueba. Ejecuta antes: scripts/make-fixtures.sh');
  process.exit(2);
}
const INSTALL = fileURLToPath(new URL('../../host/install.sh', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// El ayudante tal como se publicó en las versiones anteriores. Quien instaló uno de
// esos y recibe la extensión nueva tiene que poder seguir descargando: se prueba con
// los de verdad, sacados del historial.
const OLD_HELPERS = [
  { version: '0.1.0', source: 'd895bf8:host/offloader_host.py', features: [] },
  { version: '0.2.0', source: 'a4248c1:host/offloader_host.py', features: ['audio', 'container', 'subtitles'] },
];
const PDF_FIXTURE = fileURLToPath(new URL('../fixtures/media/docs/apuntes.pdf', import.meta.url));
const PPTX_FIXTURE = fileURLToPath(new URL('../fixtures/media/docs/tema-1.pptx', import.meta.url));
// Un diálogo de carpetas de mentira, para que las pruebas no abran nunca el de verdad:
// contesta la carpeta que diga un archivo, y si el archivo no está es que se canceló.
const FAKE_DIALOG = `#!/bin/sh
[ -f "$OFFLOADER_FAKE_ANSWER" ] || exit 1
sed -n 1p "$OFFLOADER_FAKE_ANSWER"
`;

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !(name in LAUNCHERS));
if (unknown.length > 0) {
  console.error(`Navegador desconocido: ${unknown.join(', ')}. Opciones: ${Object.keys(LAUNCHERS).join(', ')}`);
  process.exit(2);
}
const targets = requested.length > 0 ? requested : Object.keys(LAUNCHERS);
const shots = process.env.SCREENSHOT_DIR;
const API = '(globalThis.browser ?? globalThis.chrome)';

/** Carpeta personal falsa: ahí van el registro del ayudante, su configuración y los vídeos. */
function fakeHome(installHelper, { oldHelper = false } = {}) {
  const home = mkdtempSync(join(process.env.OFFLOADER_TEST_TMP ?? tmpdir(), 'offloader-home-'));
  // Carpeta privada del ayudante solo para esta prueba: así lo que se comprueba
  // es lo que deja ESTA prueba, no una descarga real que esté en marcha.
  const privateDir = join(home, 'privado');
  mkdirSync(privateDir);
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'zenity'), FAKE_DIALOG, { mode: 0o755 });
  const answer = join(home, 'respuesta-del-dialogo');
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    OFFLOADER_TMP: privateDir,
    // El único diálogo de carpetas que el ayudante puede abrir aquí es el de mentira.
    OFFLOADER_PICKER: 'zenity',
    OFFLOADER_FAKE_ANSWER: answer,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
  };
  // Como en el equipo del usuario: Firefox con el perfil en ~/.config/mozilla y sin ~/.mozilla.
  mkdirSync(join(home, '.config/mozilla/firefox'), { recursive: true });
  const prepare = ({ profile, browser }) => {
    if (installHelper) {
      const target =
        browser === 'firefox'
          ? ['--firefox-dir', join(home, '.mozilla/native-messaging-hosts')]
          : ['--chromium-dir', join(profile, 'NativeMessagingHosts')];
      execFileSync(INSTALL, target, { env: { ...process.env, ...env }, stdio: 'pipe' });
      // El instalador copia el ayudante a la carpeta de datos; para el caso
      // "ayudante antiguo" se cambia esa copia por la de la versión publicada.
      if (oldHelper) writeFileSync(join(home, '.local/share/offloader/offloader_host.py'), oldHelper);
    }
    return env;
  };
  return {
    home,
    outDir: join(home, 'Videos/Offloader'),
    cookieDir: join(privateDir, 'offloader'),
    config: join(home, '.config/offloader/config.json'),
    answer,
    prepare,
  };
}

/** ¿Empieza el archivo como dice `magic`? Es lo que distingue un documento de una página de error. */
function startsWith(file, magic) {
  return existsSync(file) && readFileSync(file).subarray(0, magic.length).equals(Buffer.from(magic, 'latin1'));
}

/** Pistas, altura y duración de un archivo de vídeo. Falla si ffprobe no lo entiende. */
function probe(file) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,height,sample_rate:format=duration', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  const info = JSON.parse(out);
  const video = info.streams.find((s) => s.codec_type === 'video');
  return {
    video: Boolean(video),
    audio: info.streams.some((s) => s.codec_type === 'audio'),
    // Frecuencia de muestreo de cada pista de audio: distingue las pistas de la película de prueba.
    rates: info.streams.filter((s) => s.codec_type === 'audio').map((s) => Number(s.sample_rate)),
    height: video?.height,
    duration: Number(info.format.duration),
  };
}

async function withBrowser(name, home, run) {
  const browser = await LAUNCHERS[name]({ prepare: home.prepare });
  try {
    return await run(browser);
  } finally {
    await browser.close().catch(() => {});
    rmSync(home.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function runDownloads(browser, site, home, requests) {
  const { check, section, summary } = checker();
  const control = await browser.open(browser.extensionUrl('popup.html'));
  const send = (request) => control.evaluate(`${API}.runtime.sendMessage(${JSON.stringify(request)})`);
  const jobs = () => control.evaluate(`${API}.storage.session.get('downloads').then((s) => s.downloads ?? [])`);

  const candidates = (pageUrl, what, ready) =>
    poll(async () => {
      const info = await control.evaluate(`(async () => {
        const api = ${API};
        const tab = (await api.tabs.query({})).find((t) => (t.url ?? '').startsWith(${JSON.stringify(pageUrl)}));
        if (!tab) return null;
        const state = (await api.storage.session.get('tab:' + tab.id))['tab:' + tab.id];
        return state ? { tabId: tab.id, state } : null;
      })()`);
      return info && ready(info.state) ? info : null;
    }, what);

  const finished = (jobId, what) =>
    poll(
      async () => {
        const job = (await jobs()).find((j) => j.id === jobId);
        return job && ['done', 'error', 'cancelled'].includes(job.status) ? job : null;
      },
      what,
      { timeout: 60000, interval: 250 },
    );
  const byKind = (state, kind) => state.candidates.find((c) => c.kind === kind);

  // ---------------------------------------------------------------------------
  section('Ayudante local');
  const status = await send({ type: 'helper-status' });
  check('responde y dice qué versiones tiene', status.ok && status.helper.available && Boolean(status.helper.ytDlp), status);
  check('encuentra ffmpeg', status.helper?.ffmpeg === true, status.helper);
  check('guarda en la carpeta configurada', status.helper?.outDir === home.outDir, status.helper?.outDir);
  check('yt-dlp y ffmpeg corren aislados (sandbox)', status.helper?.sandbox === true, status.helper);
  check(
    'dice su versión, su sistema y lo que sabe hacer',
    status.helper?.version === '0.3.0' &&
      status.helper.platform === 'linux' &&
      ['audio', 'container', 'subtitles', 'folder', 'documents', 'audiolang', 'queue'].every((feature) => status.helper.features?.includes(feature)),
    status.helper,
  );
  check(
    'dice cuánto sitio queda en la carpeta y que puede abrir el diálogo para cambiarla',
    typeof status.helper?.freeBytes === 'number' && status.helper.freeBytes > 0 && status.helper.picker === true && Array.isArray(status.helper.recentDirs),
    status.helper,
  );

  // ---------------------------------------------------------------------------
  section('Descarga de HLS, DASH y MP4 a la vez');
  const indexUrl = `${site}/index.html`;
  const indexPage = await browser.open(indexUrl);
  const index = await candidates(
    indexUrl,
    'los tres candidatos',
    (s) => byKind(s, 'hls')?.manifest && byKind(s, 'dash')?.manifest && byKind(s, 'direct'),
  );
  const ask = (kind, name, extra = {}) =>
    send({ type: 'download', tabId: index.tabId, candidateId: byKind(index.state, kind).id, name, ...extra });

  const started = {
    hls: await ask('hls', 'Clase HLS', { maxHeight: 180 }),
    dash: await ask('dash', 'Clase DASH'),
    direct: await ask('direct', 'Clase MP4: directo/1'),
  };
  check('las tres peticiones se aceptan', Object.values(started).every((r) => r.ok && r.jobId), started);

  const done = {};
  for (const [kind, response] of Object.entries(started)) {
    done[kind] = response.ok ? await finished(response.jobId, `que termine la descarga ${kind}`) : { status: 'no iniciada' };
  }
  check('las tres terminan bien', Object.values(done).every((j) => j.status === 'done'), done);

  const hlsFile = join(home.outDir, 'Clase HLS.mp4');
  const dashFile = join(home.outDir, 'Clase DASH.mp4');
  const directFile = join(home.outDir, 'Clase MP4 directo 1.mp4');
  check('HLS: el ayudante devuelve la ruta final', done.hls.path === hlsFile, done.hls.path);
  if (existsSync(hlsFile)) {
    const p = probe(hlsFile);
    check('HLS: MP4 con vídeo y audio de 6 s', p.video && p.audio && Math.abs(p.duration - 6) < 0.6, p);
    check('HLS: respeta la calidad pedida (180p)', p.height === 180, p.height);
  } else {
    check('HLS: el archivo existe', false, readdirSync(home.outDir));
  }
  if (existsSync(dashFile)) {
    const p = probe(dashFile);
    check('DASH: MP4 con vídeo y audio de 6 s', p.video && p.audio && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('DASH: el archivo existe', false, readdirSync(home.outDir));
  }
  if (existsSync(directFile)) {
    const p = probe(directFile);
    check('MP4: el nombre se sanea y el vídeo está entero', p.video && p.audio && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('MP4: el archivo existe con el nombre saneado', false, readdirSync(home.outDir));
  }

  const again = await ask('direct', 'Clase MP4: directo/1');
  const second = again.ok ? await finished(again.jobId, 'la segunda descarga del mismo vídeo') : again;
  check(
    'repetir el nombre no pisa el archivo anterior',
    second.status === 'done' && existsSync(join(home.outDir, 'Clase MP4 directo 1 (2).mp4')),
    second,
  );

  // ---------------------------------------------------------------------------
  section('Solo audio');
  const audioAsk = await ask('hls', 'Clase en audio', { mode: 'audio' });
  const audioJob = audioAsk.ok ? await finished(audioAsk.jobId, 'la descarga de solo audio') : audioAsk;
  const audioFile = join(home.outDir, 'Clase en audio.mp3');
  check('la descarga de solo audio termina y queda apuntada como audio', audioJob.status === 'done' && audioJob.mode === 'audio' && audioJob.path === audioFile, audioJob);
  if (existsSync(audioFile)) {
    const p = probe(audioFile);
    check('HLS: queda un MP3 con el sonido entero y sin imagen', p.audio && !p.video && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('HLS: el MP3 existe', false, readdirSync(home.outDir));
  }

  // La tecla "Audio" de una fila del popup, sobre el DASH (que trae el sonido aparte).
  const audioPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${index.tabId}`));
  const dashRow = `document.querySelector('.candidate[data-kind="dash"]')`;
  await poll(
    () => audioPopup.evaluate(`(() => { const b = ${dashRow}?.querySelector('button.download'); return Boolean(b) && !b.disabled; })()`),
    'la fila del DASH con el botón activo',
  );
  const picked = await audioPopup.evaluate(`(() => {
    const row = ${dashRow};
    const before = row.querySelector('button.download').textContent;
    row.querySelector('.quality[data-choice="audio"]').click();
    return {
      before,
      after: row.querySelector('button.download').textContent,
      pressed: [...row.querySelectorAll('.quality[aria-pressed="true"]')].map((key) => key.textContent),
      others: [...document.querySelectorAll('.candidate:not([data-kind="dash"]) button.download')].map((b) => b.textContent),
    };
  })()`);
  check(
    'al marcar "Audio" en una fila, su botón pasa a "Descargar audio" y las demás no cambian',
    picked.before === 'Descargar' && picked.after === 'Descargar audio' && picked.pressed.join() === 'Audio' && picked.others.every((t) => t === 'Descargar'),
    picked,
  );
  if (shots) await audioPopup.screenshot(join(shots, `popup-audio-${browser.name}.png`));
  await audioPopup.evaluate(
    `(() => { document.querySelector('#name').value = 'Audio desde el popup'; ${dashRow}.querySelector('button.download').click(); return true; })()`,
  );
  const jobRow = (page, name, what) =>
    poll(
      async () => {
        const found = await page.evaluate(`(() => {
          const r = [...document.querySelectorAll('#job-list .job')].find((row) => row.querySelector('.name')?.textContent === ${JSON.stringify(name)});
          return r ? { status: r.dataset.status, text: r.innerText, tab: document.body.dataset.tab } : null;
        })()`);
        return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
      },
      what,
      { timeout: 60000, interval: 250 },
    ).catch((err) => ({ error: err.message }));
  const audioRow = await jobRow(audioPopup, 'Audio desde el popup', 'la descarga de audio lanzada desde el popup');
  const popupAudioFile = join(home.outDir, 'Audio desde el popup.mp3');
  check('la descarga de audio del popup termina bien', audioRow.status === 'done' && audioRow.text.includes('Guardado'), audioRow);
  if (existsSync(popupAudioFile)) {
    const p = probe(popupAudioFile);
    check('DASH: queda un MP3 con el sonido entero y sin imagen', p.audio && !p.video && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('DASH: el MP3 existe', false, readdirSync(home.outDir));
  }
  const strays = readdirSync(home.outDir).filter((file) => !/\.(mp4|mp3)$/.test(file));
  check('no quedan restos (trozos, temporales) en la carpeta de destino', strays.length === 0, strays);
  await audioPopup.close();
  await indexPage.close();

  // ---------------------------------------------------------------------------
  section('Clase privada: sesión por cookie y cifrado AES-128, desde el popup');
  const unauthenticated = await fetch(`${site}/private/api/lesson/1/manifest`);
  check('sin la cookie de sesión el servidor responde 403', unauthenticated.status === 403, unauthenticated.status);

  const privateUrl = `${site}/private.html`;
  const privatePage = await browser.open(privateUrl);
  const priv = await candidates(privateUrl, 'el manifiesto privado', (s) => {
    const hls = byKind(s, 'hls');
    return hls && (hls.manifest || hls.inspectError);
  });
  const privCandidate = byKind(priv.state, 'hls');
  check('detecta el manifiesto sin extensión', privCandidate.url.endsWith('/private/api/lesson/1/manifest'), privCandidate.url);
  check('solo queda un candidato', priv.state.candidates.length === 1, priv.state.candidates.map((c) => c.url));
  check(
    'lee el cifrado AES-128 de la lista de segmentos, con la sesión de la página',
    privCandidate.manifest?.encryption === 'aes-128' && privCandidate.manifest.drm.length === 0,
    privCandidate.manifest ?? privCandidate.inspectError,
  );

  const popup = await browser.open(browser.extensionUrl(`popup.html?tab=${priv.tabId}`));
  const proposed = await poll(async () => {
    const value = await popup.evaluate('document.querySelector("#name").value');
    return value || null;
  }, 'el nombre propuesto');
  check('propone el título de la clase como nombre', proposed === 'Clase privada de prueba', proposed);
  const privFile = join(home.outDir, 'Clase privada de prueba.mp4');

  // Las descargas de antes siguen en la lista, ya terminadas.
  const finishedRows = await popup.evaluate(`[...document.querySelectorAll('#job-list .job')].map((row) => ({
    status: row.dataset.status,
    bar: getComputedStyle(row.querySelector('progress')).display,
    button: row.querySelector('button').textContent,
  }))`);
  check(
    'las descargas terminadas no enseñan barra de progreso',
    finishedRows.length >= 4 && finishedRows.every((r) => r.status === 'done' && r.bar === 'none' && r.button === 'Abrir carpeta'),
    finishedRows,
  );

  // yt-dlp solo descifra AES-128 por sí mismo si el sistema tiene pycryptodomex.
  // Sin él, lo que se comprueba es que Offloader lo dice claro en vez de fallar.
  if (status.helper?.crypto !== true) {
    console.log('  · este equipo no tiene pycryptodomex: se comprueba el aviso, no la descarga');
    const blocked = await poll(async () => {
      const found = await popup.evaluate(
        '(() => { const b = document.querySelector("button.download"); const n = document.querySelector(".note.crypto"); return b && n ? { disabled: b.disabled, note: n.textContent } : null; })()',
      );
      return found;
    }, 'el aviso de que falta el módulo de descifrado');
    check('el popup desactiva Descargar y dice qué instalar', blocked.disabled === true && blocked.note.includes('python-pycryptodomex'), blocked);
    const refused = await send({ type: 'download', tabId: priv.tabId, candidateId: privCandidate.id, name: proposed });
    check('la petición directa también se rechaza con la misma explicación', refused.ok === false && refused.error.includes('python-pycryptodomex'), refused);
    check('no se crea ningún archivo', !existsSync(privFile), readdirSync(home.outDir));
    if (shots) await popup.screenshot(join(shots, `popup-crypto-${browser.name}.png`));
    await popup.close();
    await privatePage.close();
  } else {
  await poll(
    () => popup.evaluate('(() => { const b = document.querySelector("button.download"); return Boolean(b) && !b.disabled; })()'),
    'el botón Descargar activo',
  );
  if (shots) await popup.screenshot(join(shots, `popup-videos-${browser.name}.png`));
  await popup.evaluate('document.querySelector("button.download").click()');
  const afterClick = await poll(async () => {
    const tab = await popup.evaluate('document.body.dataset.tab');
    return tab === 'downloads' ? tab : null;
  }, 'que pase a la pestaña Descargas').catch(() => null);
  check('al aceptar la descarga enseña la pestaña Descargas', afterClick === 'downloads', afterClick);
  // La lista ya tiene descargas terminadas de antes: hay que mirar la fila de esta.
  const row = await poll(
    async () => {
      const found = await popup.evaluate(`(() => {
        const rows = [...document.querySelectorAll('#job-list .job')];
        const r = rows.find((row) => row.querySelector('.name')?.textContent === ${JSON.stringify(proposed)});
        return r ? { status: r.dataset.status, text: r.innerText } : null;
      })()`);
      return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
    },
    'que la descarga termine en el popup',
    { timeout: 60000, interval: 250 },
  );
  check('el popup muestra la descarga como guardada', row.status === 'done' && row.text.includes('Guardado'), row);
  check('el popup ofrece abrir la carpeta', row.text.includes('Abrir carpeta'), row);
  if (existsSync(privFile)) {
    const p = probe(privFile);
    check('el vídeo privado se descifra y queda entero', p.video && p.audio && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo de la clase privada existe', false, { files: readdirSync(home.outDir), row });
  }
  if (shots) await popup.screenshot(join(shots, `popup-download-${browser.name}.png`));

  // Con el ayudante presente, la pestaña Seguridad dice cómo está de verdad.
  await popup.evaluate('document.querySelector(".tab[data-tab=security]").click()');
  const posture = await popup.evaluate(
    '[...document.querySelectorAll("#shield-list li")].map((li) => [li.querySelector("strong").textContent, li.dataset.state])',
  );
  check('Seguridad dice que las descargas corren aisladas', posture.some(([label, state]) => label === 'Aislado' && state === 'ok'), posture);
  if (shots) await popup.screenshot(join(shots, `popup-shield-${browser.name}.png`));
  await popup.close();
  await privatePage.close();
  }

  // El ayudante borra las cookies antes de avisar de que terminó: aquí ya no puede quedar nada.
  const leftovers = existsSync(home.cookieDir) ? readdirSync(home.cookieDir) : [];
  check('no quedan archivos temporales de cookies', leftovers.length === 0, leftovers);

  // ---------------------------------------------------------------------------
  section('Cancelar a medias');
  const slowUrl = `${site}/slow.html`;
  const slowPage = await browser.open(slowUrl);
  const slow = await candidates(slowUrl, 'el vídeo lento', (s) => byKind(s, 'direct'));
  const slowStart = await send({ type: 'download', tabId: slow.tabId, candidateId: byKind(slow.state, 'direct').id, name: 'Clase lenta' });
  check('la descarga lenta arranca', slowStart.ok, slowStart);
  if (slowStart.ok) {
    await poll(
      async () => (await jobs()).find((j) => j.id === slowStart.jobId)?.status === 'downloading',
      'que la descarga lenta esté en marcha',
      { timeout: 30000 },
    );
    await send({ type: 'cancel', jobId: slowStart.jobId });
    const cancelled = await finished(slowStart.jobId, 'que se cancele');
    check('queda como cancelada', cancelled.status === 'cancelled', cancelled);
    check('no deja un vídeo a medias con el nombre final', !existsSync(join(home.outDir, 'Clase lenta.mp4')), readdirSync(home.outDir));
  }
  await slowPage.close();

  // ---------------------------------------------------------------------------
  section('Página hostil: no se deja usar para pedir cosas con tu sesión');
  // El mismo servidor visto como dos sitios: 127.0.0.1 (la página hostil) y
  // localhost (el "otro sitio", donde el usuario tiene sesión).
  const otherSite = site.replace('127.0.0.1', 'localhost');
  const loginPage = await browser.open(`${otherSite}/private.html`);
  await candidates(`${otherSite}/private.html`, 'la sesión en el otro sitio', (s) => byKind(s, 'hls'));
  await loginPage.close();

  const fromOtherSite = (path) => requests.filter((r) => r.host.startsWith('localhost') && r.path === path);
  const mark = requests.length;
  const hostileUrl = `${site}/hostile.html`;
  const hostilePage = await browser.open(hostileUrl);
  const hostile = await candidates(hostileUrl, 'los dos "vídeos" de la página hostil', (s) => {
    const all = s.candidates.filter((c) => c.kind === 'hls');
    return all.length === 2 && all.some((c) => c.source === 'network' && c.manifest);
  });
  const declared = hostile.state.candidates.find((c) => c.url.endsWith('/probe/solo-dom.m3u8'));
  const crossSite = hostile.state.candidates.find((c) => c.url.startsWith(otherSite));
  // Margen para que, si fuera a pedirla por su cuenta, ya lo hubiera hecho.
  await new Promise((done) => setTimeout(done, 1500));
  const since = requests.slice(mark);

  check('lista la URL que la página solo declara, sin tocarla', declared?.source === 'dom' && !declared.manifest && !declared.inspectError, declared);
  check('no pide por su cuenta una URL que el navegador nunca pidió', !since.some((r) => r.path === '/probe/solo-dom.m3u8'), since.filter((r) => r.path.startsWith('/probe')));
  check('lee el manifiesto del otro sitio', crossSite?.manifest?.playlistType === 'master', crossSite);
  const inspected = since.filter((r) => r.host.startsWith('localhost') && r.path === '/media/hls/master.m3u8');
  check('pero sin mandarle la sesión que el usuario tiene allí', inspected.length >= 1 && inspected.every((r) => !r.session), inspected);

  const beforeDownload = requests.length;
  const crossDownload = await send({ type: 'download', tabId: hostile.tabId, candidateId: crossSite.id, name: 'Desde pagina hostil' });
  const crossDone = crossDownload.ok ? await finished(crossDownload.jobId, 'la descarga desde la página hostil') : crossDownload;
  const duringDownload = requests.slice(beforeDownload).filter((r) => r.host.startsWith('localhost'));
  check('la descarga funciona (el vídeo es público)', crossDone.status === 'done', crossDone);
  check('y tampoco lleva la sesión del otro sitio', duringDownload.length > 0 && duringDownload.every((r) => !r.session), duringDownload.filter((r) => r.session));
  check('la sesión del otro sitio existe de verdad (la prueba no es vacía)', fromOtherSite('/private/api/lesson/1/manifest').some((r) => r.session), fromOtherSite('/private/api/lesson/1/manifest'));
  await hostilePage.close();

  // ---------------------------------------------------------------------------
  section('Probar con la dirección de la página, con y sin sesión');
  // A estas alturas el navegador tiene sesión en 127.0.0.1 (la puso private.html).
  // La página se cierra nada más lanzar la descarga: lo que el servidor reciba
  // después lo ha pedido yt-dlp, no el navegador.
  const viaPage = async (name, useSession) => {
    const tabUrl = `${site}/index.html?probar=${useSession ? 'con' : 'sin'}`;
    const tab = await browser.open(tabUrl);
    const info = await candidates(tabUrl, 'la página de prueba', (s) => byKind(s, 'direct'));
    const response = await send({ type: 'download-page', tabId: info.tabId, name, ...(useSession ? { useSession: true } : {}) });
    await tab.close();
    const mark = requests.length;
    const job = response.ok ? await finished(response.jobId, `la descarga "${name}"`) : response;
    return { response, job, seen: requests.slice(mark).filter((r) => r.host.startsWith('127.0.0.1')) };
  };

  const anonymous = await viaPage('Pagina sin sesion', false);
  check('yt-dlp encuentra el vídeo a partir de la dirección de la página', anonymous.job.status === 'done', anonymous.job);
  const pageFile = join(home.outDir, 'Pagina sin sesion.mp4');
  if (existsSync(pageFile)) {
    const p = probe(pageFile);
    check('y el archivo es el vídeo de la página, entero', p.video && p.audio && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo descargado por dirección existe', false, readdirSync(home.outDir));
  }
  check('sin pedirlo, la descarga no lleva tu sesión', anonymous.seen.length > 0 && anonymous.seen.every((r) => !r.session), anonymous.seen.filter((r) => r.session));

  const withSession = await viaPage('Pagina con sesion', true);
  check('con "Con mi sesión", sí la lleva', withSession.job.status === 'done' && withSession.seen.some((r) => r.session), { job: withSession.job.status, seen: withSession.seen.length });

  // El enlace del popup, en una página que no es de ninguna plataforma conocida.
  const linkUrl = `${site}/index.html?probar=enlace`;
  const linkTab = await browser.open(linkUrl);
  const linkInfo = await candidates(linkUrl, 'la página para el enlace', (s) => byKind(s, 'direct'));
  const linkPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${linkInfo.tabId}`));
  const link = await poll(async () => {
    const found = await linkPopup.evaluate(
      '(() => { const b = document.querySelector("#try-page"); return { hidden: b.hidden, text: b.textContent }; })()',
    );
    return found.hidden === false ? found : null;
  }, 'el enlace "probar con la dirección de esta página"').catch((err) => ({ error: err.message }));
  check('el popup ofrece probar con la dirección de la página', link.text?.includes('Probar con la dirección de esta página'), link);
  await linkPopup.evaluate(
    '(() => { document.querySelector("#name").value = "Desde el enlace"; document.querySelector("#try-page").click(); return true; })()',
  );
  const linkRow = await poll(
    async () => {
      const found = await linkPopup.evaluate(`(() => {
        const r = [...document.querySelectorAll('#job-list .job')].find((row) => row.querySelector('.name')?.textContent === 'Desde el enlace');
        return r ? { status: r.dataset.status, tab: document.body.dataset.tab } : null;
      })()`);
      return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
    },
    'la descarga lanzada desde el enlace',
    { timeout: 60000, interval: 250 },
  ).catch((err) => ({ error: err.message }));
  check('el enlace descarga y enseña la pestaña Descargas', linkRow.status === 'done' && linkRow.tab === 'downloads', linkRow);
  if (shots) await linkPopup.screenshot(join(shots, `popup-trypage-${browser.name}.png`));
  await linkPopup.close();
  await linkTab.close();

  // ---------------------------------------------------------------------------
  section('Gesto: Alt + doble clic sobre el vídeo');
  const centerOf = (selector) =>
    `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`;
  const toastState = (page) => page.evaluate('document.querySelector("[data-offloader-toast]")?.dataset.state ?? null');
  const settle = (ms = 1200) => new Promise((done) => setTimeout(done, ms));
  const gestureJobsOf = async (tabId) => (await jobs()).filter((j) => j.viaGesture && j.tabId === tabId);

  const gestureUrl = `${site}/gesture.html`;
  const gesturePage = await browser.open(gestureUrl);
  const gesture = await candidates(
    gestureUrl,
    'el vídeo de la página y el del iframe',
    (s) => byKind(s, 'direct') && byKind(s, 'dash')?.manifest,
  );
  const gestureJobs = () => gestureJobsOf(gesture.tabId);
  const seenByPage = () => gesturePage.evaluate('window.dobles');
  const video = await gesturePage.evaluate(centerOf('#directo'));

  await gesturePage.doubleClick(video.x, video.y);
  await settle();
  const plain = await seenByPage();
  check('el doble clic sin Alt no descarga nada', (await gestureJobs()).length === 0, await gestureJobs());
  check(
    'y llega intacto a la página (pantalla completa sigue funcionando)',
    plain.length === 1 && plain[0].alt === false && plain[0].anulado === false && plain[0].sobre === 'directo',
    plain,
  );

  await gesturePage.evaluate('(() => { window.gestoFalso(); return true; })()');
  await settle();
  check('un Alt + doble clic fabricado por la página no descarga nada', (await gestureJobs()).length === 0, await gestureJobs());

  const heading = await gesturePage.evaluate(centerOf('#titulo'));
  await gesturePage.doubleClick(heading.x, heading.y, { alt: true });
  await settle();
  const outside = (await seenByPage()).at(-1);
  check(
    'Alt + doble clic fuera de un vídeo no hace nada',
    (await gestureJobs()).length === 0 && outside?.sobre === 'titulo' && outside.alt === true && outside.anulado === false,
    outside,
  );

  const seenBefore = (await seenByPage()).length;
  await gesturePage.doubleClick(video.x, video.y, { alt: true });
  const launched = await poll(async () => (await gestureJobs())[0] ?? null, 'la descarga lanzada por el gesto').catch((err) => ({ error: err.message }));
  check('Alt + doble clic sobre el vídeo lanza la descarga, con el título como nombre', launched.kind === 'direct' && launched.name === 'Clase con gesto', launched);
  check('la página no ve ese doble clic: no salta la pantalla completa', (await seenByPage()).length === seenBefore, await seenByPage());
  if (launched.id) {
    const firstToast = await poll(() => toastState(gesturePage), 'el aviso en la página').catch(() => null);
    check('aparece el aviso dentro de la página', ['starting', 'downloading', 'processing', 'done'].includes(firstToast), firstToast);
    const gestureDone = await finished(launched.id, 'la descarga del gesto');
    const savedToast = await poll(async () => (await toastState(gesturePage)) === 'done', 'el aviso de guardado').catch(() => false);
    check('la descarga termina y el aviso lo dice', gestureDone.status === 'done' && savedToast === true, { job: gestureDone.status, toast: await toastState(gesturePage) });
    if (shots) await gesturePage.screenshot(join(shots, `page-toast-${browser.name}.png`));
    const gestureFile = join(home.outDir, 'Clase con gesto.mp4');
    check('el archivo queda entero', existsSync(gestureFile) && probe(gestureFile).video && probe(gestureFile).audio, readdirSync(home.outDir));

    const inner = await gesturePage.evaluate(`(() => {
      const frame = document.querySelector('#reproductor');
      const outer = frame.getBoundingClientRect();
      const r = frame.contentDocument.querySelector('#interno').getBoundingClientRect();
      return { x: Math.round(outer.left + frame.clientLeft + r.left + r.width / 2), y: Math.round(outer.top + frame.clientTop + r.top + r.height / 2) };
    })()`);
    await gesturePage.doubleClick(inner.x, inner.y, { alt: true });
    const framed = await poll(async () => (await gestureJobs()).find((j) => j.kind === 'dash') ?? null, 'la descarga del vídeo del iframe').catch((err) => ({ error: err.message }));
    const framedDone = framed.id ? await finished(framed.id, 'la descarga del iframe') : framed;
    check('dentro de un iframe baja el stream de ese iframe', framedDone.status === 'done' && framedDone.kind === 'dash', framedDone);
  }
  await gesturePage.close();

  // Vídeo con DRM: avisa y no baja nada.
  const drmGestureUrl = `${site}/drm.html?gesto=1`;
  const drmTab = await browser.open(drmGestureUrl);
  const drmInfo = await candidates(drmGestureUrl, 'las señales de DRM', (s) => s.drmSignals.length > 0 && byKind(s, 'hls')?.manifest);
  const drmVideo = await drmTab.evaluate(centerOf('#v'));
  await drmTab.doubleClick(drmVideo.x, drmVideo.y, { alt: true });
  const drmToast = await poll(() => toastState(drmTab), 'el aviso de DRM').catch(() => null);
  check('sobre un vídeo con DRM avisa y no descarga', drmToast === 'error' && (await gestureJobsOf(drmInfo.tabId)).length === 0, drmToast);
  await drmTab.close();

  // Varios vídeos posibles y ninguna pista: no adivina.
  const manyUrl = `${site}/many.html`;
  const manyTab = await browser.open(manyUrl);
  const manyInfo = await candidates(manyUrl, 'los dos streams', (s) => byKind(s, 'hls')?.manifest && byKind(s, 'dash')?.manifest);
  const manyVideo = await manyTab.evaluate(centerOf('#v'));
  await manyTab.doubleClick(manyVideo.x, manyVideo.y, { alt: true });
  const manyToast = await poll(() => toastState(manyTab), 'el aviso de que hay varios').catch(() => null);
  check('con varios vídeos posibles pide elegir en vez de adivinar', manyToast === 'info' && (await gestureJobsOf(manyInfo.tabId)).length === 0, manyToast);
  await manyTab.close();

  // Apagado, el gesto no existe: el doble clic pasa de largo.
  const offGestureUrl = `${site}/gesture.html?apagado=1`;
  const offTab = await browser.open(offGestureUrl);
  const offInfo = await candidates(offGestureUrl, 'la página antes de apagar', (s) => byKind(s, 'direct'));
  await control.evaluate(`${API}.storage.local.set({ settings: { enabled: false } }).then(() => true)`);
  await settle(800);
  const offVideo = await offTab.evaluate(centerOf('#directo'));
  await offTab.doubleClick(offVideo.x, offVideo.y, { alt: true });
  await settle();
  const offSeen = await offTab.evaluate('window.dobles');
  check(
    'apagado, Alt + doble clic no descarga y llega a la página',
    (await gestureJobsOf(offInfo.tabId)).length === 0 && offSeen.length === 1 && offSeen[0].anulado === false,
    offSeen,
  );
  await control.evaluate(`${API}.storage.local.set({ settings: { enabled: true } }).then(() => true)`);
  await settle(500);
  await offTab.close();

  // ---------------------------------------------------------------------------
  section('Presentaciones y documentos');
  const isDoc = (c) => c.kind === 'doc';
  const docsUrl = `${site}/docs.html`;
  const docsPage = await browser.open(docsUrl);
  const docsInfo = await candidates(docsUrl, 'los documentos de la página', (s) => s.candidates.filter(isDoc).length === 6);
  const docAt = (path) => docsInfo.state.candidates.find((c) => isDoc(c) && new URL(c.url).pathname === path);
  // Se pide con el nombre de la página: solo se usa si el documento no dice cómo se llama.
  const saveDoc = async (path, what) => {
    const mark = requests.length;
    const response = await send({ type: 'download', tabId: docsInfo.tabId, candidateId: docAt(path).id, name: 'Tema 3 redes' });
    const job = response.ok ? await finished(response.jobId, what) : response;
    return { job, seen: requests.slice(mark).filter((r) => r.path === path) };
  };

  const notes = await saveDoc('/media/docs/apuntes.pdf', 'la descarga del PDF');
  const notesFile = join(home.outDir, 'Apuntes del tema 3.pdf');
  check(
    'un PDF enlazado se guarda con el texto del enlace como nombre',
    notes.job.status === 'done' && notes.job.path === notesFile && notes.job.kind === 'doc' && notes.job.format === 'pdf',
    notes.job,
  );
  check(
    'y es el documento entero, tal cual lo sirve el sitio',
    startsWith(notesFile, '%PDF-') && statSync(notesFile).size === statSync(PDF_FIXTURE).size,
    existsSync(notesFile) ? statSync(notesFile).size : readdirSync(home.outDir),
  );

  const slides = await saveDoc('/media/docs/tema-1.pptx', 'la descarga de la presentación');
  const slidesFile = join(home.outDir, 'tema 1.pptx');
  check(
    'una presentación cuyo enlace solo dice "Descargar" toma el nombre de su dirección',
    slides.job.status === 'done' && slides.job.path === slidesFile && slides.job.format === 'pptx',
    slides.job,
  );
  check(
    'y es el PowerPoint entero',
    startsWith(slidesFile, 'PK\x03\x04') && statSync(slidesFile).size === statSync(PPTX_FIXTURE).size,
    existsSync(slidesFile) ? statSync(slidesFile).size : readdirSync(home.outDir),
  );

  const guide = await saveDoc('/private/media/docs/apuntes.pdf', 'la descarga del documento privado');
  const guideFile = join(home.outDir, 'Guía del alumno.pdf');
  check(
    'un documento solo para alumnos se baja con la sesión de la página',
    guide.job.status === 'done' && guide.job.path === guideFile && startsWith(guideFile, '%PDF-') && guide.seen.some((r) => r.session),
    { job: guide.job, seen: guide.seen },
  );

  const handout = await saveDoc('/api/material/7', 'la descarga del documento sin extensión');
  const handoutFile = join(home.outDir, 'Guia del curso.pdf');
  check(
    'uno servido desde una dirección sin extensión se guarda con el nombre que le da el sitio',
    handout.job.status === 'done' && handout.job.path === handoutFile && startsWith(handoutFile, '%PDF-'),
    handout.job,
  );

  const expired = await saveDoc('/docs/caducado.pdf', 'la descarga que devuelve una página');
  check(
    'si el sitio contesta con una página en vez del documento, se dice y no se guarda nada',
    expired.job.status === 'error' &&
      (expired.job.error ?? '').includes('página web en vez del documento') &&
      !readdirSync(home.outDir).some((file) => file.startsWith('Examen resuelto')),
    { job: expired.job, files: readdirSync(home.outDir) },
  );

  // Desde el popup: se abre por la pestaña Documentos y cada fila dice cómo quedó.
  const docsPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${docsInfo.tabId}`));
  const docRows = (page) =>
    page.evaluate(`[...document.querySelectorAll('#doc-list .candidate')].map((row) => ({
      name: row.querySelector('.name').textContent,
      button: row.querySelector('button.download').textContent,
      disabled: row.querySelector('button.download').disabled,
      saved: Boolean(row.querySelector('.meta .saved')),
      quiet: row.querySelector('button.download').classList.contains('ghost'),
      error: row.querySelector('.note.error')?.textContent ?? '',
    }))`);
  const docsReady = await poll(async () => {
    const rows = await docRows(docsPopup);
    return rows.length === 6 && rows.every((r) => r.button === 'Descargar') && rows.some((r) => !r.disabled) ? rows : null;
  }, 'las filas de documentos con el botón activo').catch((err) => ({ error: err.message }));
  const rowOf = (rows, name) => (Array.isArray(rows) ? rows.find((r) => r.name === name) : undefined);
  check(
    'el popup se abre por Documentos y apunta lo ya guardado y lo que falló',
    (await docsPopup.evaluate('document.body.dataset.tab')) === 'docs' &&
      rowOf(docsReady, 'Apuntes del tema 3')?.saved === true &&
      rowOf(docsReady, 'Guía del alumno')?.saved === true &&
      rowOf(docsReady, 'Examen resuelto')?.error.includes('página web') &&
      rowOf(docsReady, 'Esquema de la red')?.saved === false,
    docsReady,
  );
  const folderBar = await docsPopup.evaluate(`({
    hidden: document.querySelector('#folder').hidden,
    label: document.querySelector('#folder-open').textContent,
    title: document.querySelector('#folder-open').title,
    free: document.querySelector('#folder-free').textContent,
    change: !document.querySelector('#folder-change').hidden,
  })`);
  check(
    'y enseña abajo dónde se guarda, cuánto sitio queda y cómo cambiarlo',
    folderBar.hidden === false && folderBar.label === 'Videos › Offloader' && folderBar.title.startsWith(home.outDir) && /\d.* libres$/.test(folderBar.free) && folderBar.change,
    folderBar,
  );
  await docsPopup.evaluate(`(() => {
    const row = [...document.querySelectorAll('#doc-list .candidate')].find((r) => r.querySelector('.name').textContent === 'Esquema de la red');
    row.querySelector('button.download').click();
    return true;
  })()`);
  const viewerRow = await poll(async () => {
    const row = rowOf(await docRows(docsPopup), 'Esquema de la red');
    return row?.saved || row?.error ? row : null;
  }, 'que se guarde el documento del visor', { timeout: 30000 }).catch((err) => ({ error: err.message }));
  const viewerFile = join(home.outDir, 'Esquema de la red.pdf');
  check(
    'el botón de una fila guarda ese documento y la fila lo dice, sin salir de la pestaña',
    viewerRow.saved === true && startsWith(viewerFile, '%PDF-') && (await docsPopup.evaluate('document.body.dataset.tab')) === 'docs',
    viewerRow,
  );
  if (shots) await docsPopup.screenshot(join(shots, `popup-docs-saved-${browser.name}.png`));
  await docsPopup.evaluate('document.querySelector(".tab[data-tab=downloads]").click()');
  const docJobRow = await docsPopup.evaluate(`(() => {
    const r = [...document.querySelectorAll('#job-list .job')].find((row) => row.querySelector('.name')?.textContent === 'Esquema de la red');
    return r ? { status: r.dataset.status, text: r.innerText } : null;
  })()`);
  check('y la descarga queda en la lista de Descargas como las demás', docJobRow?.status === 'done' && docJobRow.text.includes('Guardado'), docJobRow);
  if (shots) await docsPopup.screenshot(join(shots, `popup-docs-jobs-${browser.name}.png`));
  await docsPopup.close();
  await docsPage.close();
  {
    const hidden = readdirSync(home.outDir).filter((file) => file.startsWith('.'));
    check('no queda ninguna carpeta de trabajo en la de destino', hidden.length === 0, hidden);
    const cookiesLeft = existsSync(home.cookieDir) ? readdirSync(home.cookieDir) : [];
    check('ni cookies de las descargas de documentos', cookiesLeft.length === 0, cookiesLeft);
  }

  // Un documento de otro sitio: la página hostil no consigue que viaje la sesión que hay allí.
  {
    const hostileDocsUrl = `${site}/docs-hostile.html`;
    const hostileDocsPage = await browser.open(hostileDocsUrl);
    const hostileDocs = await candidates(hostileDocsUrl, 'el documento de otro sitio', (s) => s.candidates.some(isDoc));
    const foreign = hostileDocs.state.candidates.find(isDoc);
    const mark = requests.length;
    const response = await send({ type: 'download', tabId: hostileDocs.tabId, candidateId: foreign.id, name: 'x' });
    const job = response.ok ? await finished(response.jobId, 'la descarga del documento de otro sitio') : response;
    const seen = requests.slice(mark).filter((r) => r.host.startsWith('localhost') && r.path === '/private/media/docs/apuntes.pdf');
    check(
      'un documento de otro sitio se pide sin la sesión que tienes allí, y sin ella no baja',
      job.status === 'error' && seen.length >= 1 && seen.every((r) => !r.session) && !readdirSync(home.outDir).some((file) => file.startsWith('Tus apuntes privados')),
      { job, seen },
    );
    await hostileDocsPage.close();
  }

  // ---------------------------------------------------------------------------
  section('Descargar todos: tres a la vez y el resto en cola');
  const manyDocsUrl = `${site}/docs-many.html`;
  const manyDocsPage = await browser.open(manyDocsUrl);
  const manyDocs = await candidates(manyDocsUrl, 'los cinco temas', (s) => s.candidates.filter(isDoc).length === 5);
  const allPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${manyDocs.tabId}`));
  await poll(
    () => allPopup.evaluate(`document.querySelectorAll('#doc-list .candidate').length === 5 && !document.querySelector('#docs-all').disabled`),
    'el botón "Descargar todos" activo',
  );
  await allPopup.evaluate('(() => { document.querySelector("#docs-all").click(); return true; })()');
  const tabJobs = async () => (await jobs()).filter((j) => j.tabId === manyDocs.tabId);
  const waiting = await poll(
    async () => {
      const mine = await tabJobs();
      const queued = mine.filter((j) => j.status === 'queued').length;
      const running = mine.filter((j) => ['starting', 'downloading', 'processing'].includes(j.status)).length;
      return mine.length === 5 && queued === 2 ? { queued, running, statuses: mine.map((j) => j.status) } : null;
    },
    'que dos documentos queden en cola',
    { timeout: 15000, interval: 50 },
  ).catch((err) => ({ error: err.message }));
  check('se piden los cinco: tres bajan y dos esperan su turno', waiting.queued === 2 && waiting.running === 3, waiting);
  const queueLabels = await poll(async () => {
    const labels = await allPopup.evaluate(`[...document.querySelectorAll('#doc-list button.download')].map((b) => b.textContent)`);
    return labels.filter((l) => l === 'En cola').length === 2 ? labels : null;
  }, 'que el popup diga cuáles están en cola', { timeout: 5000, interval: 50 }).catch((err) => ({ error: err.message }));
  check(
    'el popup dice cuáles bajan y cuáles están en cola',
    Array.isArray(queueLabels) && queueLabels.filter((l) => l === 'En cola').length === 2 && queueLabels.filter((l) => l === 'Descargando…').length === 3,
    queueLabels,
  );
  if (shots) await allPopup.screenshot(join(shots, `popup-docs-queue-${browser.name}.png`));
  // Si no acaban a tiempo, el detalle dice cómo iba cada uno al rendirse, no solo que se agotó el tiempo.
  let lastJobs = [];
  const queueStart = Date.now();
  const allDone = await poll(
    async () => {
      const mine = await tabJobs();
      lastJobs = mine;
      return mine.length === 5 && mine.every((j) => ['done', 'error', 'cancelled'].includes(j.status)) ? mine : null;
    },
    'que terminen los cinco documentos',
    { timeout: 60000, interval: 250 },
  ).catch(() => lastJobs);
  check(
    'acaban los cinco, cada uno con su nombre',
    allDone.length === 5 && allDone.every((j) => j.status === 'done') && [1, 2, 3, 4, 5].every((n) => startsWith(join(home.outDir, `Tema ${n}.pdf`), '%PDF-')),
    {
      seconds: Math.round((Date.now() - queueStart) / 1000),
      jobs: allDone.map((j) => [j.name, j.status, j.percent ?? null, j.error ?? null]),
      files: readdirSync(home.outDir).filter((f) => f.startsWith('Tema') || f.startsWith('.offloader-')),
    },
  );
  const savedAll = await poll(async () => {
    const rows = await docRows(allPopup);
    return rows.every((r) => r.saved) ? rows : null;
  }, 'que el popup los dé todos por guardados').catch((err) => ({ error: err.message }));
  check('y el popup los da todos por guardados', Array.isArray(savedAll) && savedAll.length === 5, savedAll);
  await allPopup.close();
  await manyDocsPage.close();

  // ---------------------------------------------------------------------------
  section('Película con dos pistas de audio');
  const multiUrl = `${site}/multi.html`;
  const multiPage = await browser.open(multiUrl);
  const multi = await candidates(multiUrl, 'la película con sus idiomas', (s) => byKind(s, 'hls')?.manifest?.audioLangs);
  const movie = byKind(multi.state, 'hls');
  // Las dos pistas se distinguen por su frecuencia: 44100 Hz la española, 48000 Hz la inglesa.
  const film = async (name, extra = {}) => {
    const response = await send({ type: 'download', tabId: multi.tabId, candidateId: movie.id, name, ...extra });
    const job = response.ok ? await finished(response.jobId, `la descarga "${name}"`) : response;
    const file = join(home.outDir, `${name}.mp4`);
    return { job, probe: existsSync(file) ? probe(file) : null };
  };
  const original = await film('Pelicula sin elegir');
  check(
    'sin elegir idioma baja la pista que la película trae por defecto',
    original.job.status === 'done' && original.probe?.video === true && String(original.probe.rates) === '44100',
    original,
  );
  const english = await film('Pelicula en ingles', { audioLang: 'en' });
  check(
    'pidiendo inglés baja el vídeo con esa pista, y solo esa',
    english.job.status === 'done' && english.probe?.video === true && String(english.probe.rates) === '48000' && Math.abs(english.probe.duration - 6) < 0.6,
    english,
  );

  // Con un idioma preferido en las opciones, sale marcado y es el que se baja sin tocar nada.
  await control.evaluate(`${API}.storage.local.set({ settings: { enabled: true, audioLangs: ['en'] } }).then(() => true)`);
  const preferred = await film('Pelicula con preferencia');
  check('con inglés preferido en las opciones, es el que baja sin decir nada', String(preferred.probe?.rates) === '48000', preferred);
  const moviePopup = await browser.open(browser.extensionUrl(`popup.html?tab=${multi.tabId}`));
  const movieRow = `document.querySelector('.candidate[data-kind="hls"]')`;
  const marked = await poll(async () => {
    const keys = await moviePopup.evaluate(`(() => {
      const row = ${movieRow};
      const button = row?.querySelector('button.download');
      if (!button || button.disabled) return null;
      return [...row.querySelectorAll('.lang')].map((k) => [k.dataset.lang, k.getAttribute('aria-pressed'), k.disabled]);
    })()`);
    return keys?.length === 2 ? keys : null;
  }, 'las teclas de idioma de la película').catch((err) => ({ error: err.message }));
  check('y el popup lo trae marcado', JSON.stringify(marked) === JSON.stringify([['es', 'false', false], ['en', 'true', false]]), marked);
  if (shots) await moviePopup.screenshot(join(shots, `popup-movie-${browser.name}.png`));
  await moviePopup.evaluate(`(() => {
    const row = ${movieRow};
    row.querySelector('.lang[data-lang="es"]').click();
    document.querySelector('#name').value = 'Pelicula desde el popup';
    row.querySelector('button.download').click();
    return true;
  })()`);
  const movieJob = await jobRow(moviePopup, 'Pelicula desde el popup', 'la película lanzada desde el popup');
  const popupMovie = join(home.outDir, 'Pelicula desde el popup.mp4');
  check(
    'lo que se marca en la fila manda sobre la preferencia',
    movieJob.status === 'done' && existsSync(popupMovie) && String(probe(popupMovie).rates) === '44100',
    { row: movieJob, rates: existsSync(popupMovie) ? probe(popupMovie).rates : null },
  );
  await control.evaluate(`${API}.storage.local.set({ settings: { enabled: true } }).then(() => true)`);
  await moviePopup.close();
  await multiPage.close();

  // ---------------------------------------------------------------------------
  section('Página de opciones');
  const options = await browser.open(browser.extensionUrl('options.html'));
  const stored = () => control.evaluate(`${API}.storage.local.get('settings').then((s) => s.settings ?? null)`);
  const pressedIn = (page, group) =>
    page.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${group} .quality[aria-pressed="true"]`)})].map((key) => key.textContent).join()`);
  const optionsView = async () => ({
    mode: await pressedIn(options, '#mode'),
    quality: await pressedIn(options, '#quality'),
    container: await pressedIn(options, '#container'),
    audio: await pressedIn(options, '#audio'),
    subtitles: await options.evaluate('document.querySelector("#subtitles").value'),
    audioLangs: await options.evaluate('document.querySelector("#audio-langs").value'),
    gesture: await options.evaluate('document.querySelector("#gesture").checked'),
  });
  const press = (group, label) =>
    options.evaluate(`(() => {
      const key = [...document.querySelectorAll(${JSON.stringify(`${group} .quality`)})].find((b) => b.textContent === ${JSON.stringify(label)});
      key.click();
      return true;
    })()`);
  const savedAs = (what, ready) =>
    poll(async () => {
      const settings = await stored();
      return settings && ready(settings) ? settings : null;
    }, what).catch((err) => ({ error: err.message }));

  await poll(() => options.evaluate('document.querySelectorAll("#helper dd").length >= 5'), 'el estado del ayudante en las opciones');
  const initial = await optionsView();
  check(
    'arranca con los valores de siempre: vídeo, la mejor calidad, MP4, MP3 y el atajo activo',
    initial.mode === 'Vídeo' && initial.quality === 'La mejor' && initial.container === 'MP4' && initial.audio === 'MP3' && initial.subtitles === '' && initial.audioLangs === '' && initial.gesture === true,
    initial,
  );
  const helperFacts = await options.evaluate('document.querySelector("#helper").textContent + " " + document.querySelector("#folder-path").textContent');
  check(
    'dice cómo está el ayudante, dónde guarda y dónde está su configuración',
    helperFacts.includes('Instalado, versión 0.3.0 (Linux)') &&
      helperFacts.includes(home.outDir) &&
      helperFacts.includes('~/.config/offloader/config.json') &&
      helperFacts.includes('Presentaciones y documentos'),
    helperFacts,
  );
  check('no avisa de ayudante antiguo', (await options.evaluate('document.querySelector("#outdated").hidden')) === true);

  // Escribir idiomas y pulsar acto seguido una tecla son dos guardados casi a la vez: no se pueden pisar.
  await options.evaluate(`(() => {
    const box = document.querySelector('#subtitles');
    box.value = 'es, EN, all, --exec';
    box.dispatchEvent(new Event('change'));
    [...document.querySelectorAll('#container .quality')].find((b) => b.textContent === 'MKV').click();
    [...document.querySelectorAll('#quality .quality')].find((b) => b.textContent === '360p').click();
    return true;
  })()`);
  const videoSettings = await savedAs('que se guarden MKV, 360p y los idiomas', (s) => s.container === 'mkv' && s.maxHeight === 360 && s.subtitles.length > 0);
  check(
    'tres cambios seguidos se guardan los tres, y los idiomas se limpian',
    videoSettings.container === 'mkv' && videoSettings.maxHeight === 360 && videoSettings.subtitles?.join() === 'es,en' && videoSettings.enabled === true,
    videoSettings,
  );
  const shown = await optionsView();
  check('la página enseña lo guardado', shown.container === 'MKV' && shown.quality === '360p' && shown.subtitles === 'es, en', shown);

  await options.evaluate(`(() => {
    const box = document.querySelector('#audio-langs');
    box.value = 'EN, es, all, --exec';
    box.dispatchEvent(new Event('change'));
    return true;
  })()`);
  const langSettings = await savedAs('que se guarden los idiomas del audio', (s) => (s.audioLangs ?? []).length > 0);
  check(
    'los idiomas preferidos del audio se guardan limpios y por orden, sin perder lo anterior',
    langSettings.audioLangs?.join() === 'en,es' && langSettings.container === 'mkv',
    langSettings,
  );

  const optionsTabUrl = `${site}/index.html?opciones=1`;
  const optionsTab = await browser.open(optionsTabUrl);
  const optionsInfo = await candidates(optionsTabUrl, 'los vídeos con las opciones cambiadas', (s) => byKind(s, 'hls')?.manifest && byKind(s, 'direct'));
  const hlsRow = `document.querySelector('.candidate[data-kind="hls"]')`;
  const rowView = (page) =>
    poll(
      () =>
        page.evaluate(`(() => {
          const row = ${hlsRow};
          const button = row?.querySelector('button.download');
          if (!button || button.disabled) return null;
          return {
            pressed: [...row.querySelectorAll('.quality[aria-pressed="true"]')].map((key) => key.textContent).join(),
            button: button.textContent,
            tip: document.querySelector('#gesture-tip').hidden,
          };
        })()`),
      'la fila del HLS en el popup',
    );
  let optionsPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${optionsInfo.tabId}`));
  const capped = await rowView(optionsPopup);
  check('el popup marca de entrada la calidad máxima elegida en las opciones', capped.pressed === '360p' && capped.button === 'Descargar', capped);
  await optionsPopup.close();

  // Sin decir nada en la petición: contenedor y subtítulos salen de las opciones.
  const mkvAsk = await send({ type: 'download', tabId: optionsInfo.tabId, candidateId: byKind(optionsInfo.state, 'hls').id, name: 'Clase en MKV' });
  const mkvJob = mkvAsk.ok ? await finished(mkvAsk.jobId, 'la descarga en MKV') : mkvAsk;
  const mkvFile = join(home.outDir, 'Clase en MKV.mkv');
  check('con MKV elegido, el vídeo se guarda como .mkv', mkvJob.status === 'done' && mkvJob.path === mkvFile, mkvJob);
  if (existsSync(mkvFile)) {
    const p = probe(mkvFile);
    check('y está entero, aunque se pidieran subtítulos que el sitio no tiene', p.video && p.audio && p.height === 360 && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo .mkv existe', false, readdirSync(home.outDir));
  }

  await press('#mode', 'Solo audio');
  await press('#audio', 'M4A');
  const audioSettings = await savedAs('que se guarde solo audio en M4A', (s) => s.mode === 'audio' && s.audioFormat === 'm4a');
  check('solo audio en M4A queda guardado sin perder lo anterior', audioSettings.mode === 'audio' && audioSettings.audioFormat === 'm4a' && audioSettings.container === 'mkv', audioSettings);
  if (shots) await options.screenshot(join(shots, `options-${browser.name}.png`));

  optionsPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${optionsInfo.tabId}`));
  const audioDefault = await rowView(optionsPopup);
  check('con "solo audio" por defecto, el popup marca "Audio" y el botón lo dice', audioDefault.pressed === 'Audio' && audioDefault.button === 'Descargar audio', audioDefault);
  check('el popup recuerda el atajo mientras está activo', audioDefault.tip === false, audioDefault);
  if (shots) await optionsPopup.screenshot(join(shots, `popup-audio-default-${browser.name}.png`));
  await optionsPopup.close();
  await optionsTab.close();

  // El atajo baja lo que digan las opciones: aquí, solo el audio y en M4A.
  const audioGestureUrl = `${site}/gesture.html?audio=1`;
  const audioGestureTab = await browser.open(audioGestureUrl);
  const audioGesture = await candidates(audioGestureUrl, 'el vídeo para el atajo con audio', (s) => byKind(s, 'direct'));
  const audioVideo = await audioGestureTab.evaluate(centerOf('#directo'));
  await audioGestureTab.doubleClick(audioVideo.x, audioVideo.y, { alt: true });
  const audioLaunched = await poll(async () => (await gestureJobsOf(audioGesture.tabId))[0] ?? null, 'la descarga de audio lanzada por el atajo').catch((err) => ({ error: err.message }));
  const audioGestureDone = audioLaunched.id ? await finished(audioLaunched.id, 'la descarga de audio del atajo') : audioLaunched;
  check(
    'con "solo audio" en las opciones, Alt + doble clic guarda el audio en M4A',
    audioGestureDone.status === 'done' && audioGestureDone.mode === 'audio' && /\.m4a$/.test(audioGestureDone.path ?? ''),
    audioGestureDone,
  );
  if (audioGestureDone.path && existsSync(audioGestureDone.path)) {
    const p = probe(audioGestureDone.path);
    check('y el archivo es solo sonido', p.audio && !p.video && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo de audio del atajo existe', false, readdirSync(home.outDir));
  }
  const audioToast = await poll(async () => (await toastState(audioGestureTab)) === 'done', 'el aviso de audio guardado').catch(() => false);
  check('el aviso de la página dice que se guardó', audioToast === true, await toastState(audioGestureTab));
  await audioGestureTab.close();

  // Atajo desactivado: el doble clic con Alt vuelve a ser cosa de la página.
  await options.evaluate('(() => { document.querySelector("#gesture").click(); return true; })()');
  const gestureOff = await savedAs('que se guarde el atajo desactivado', (s) => s.gesture === false);
  check('desactivar el atajo se guarda', gestureOff.gesture === false && gestureOff.mode === 'audio', gestureOff);
  const noGestureUrl = `${site}/gesture.html?sinatajo=1`;
  const noGestureTab = await browser.open(noGestureUrl);
  const noGesture = await candidates(noGestureUrl, 'la página con el atajo desactivado', (s) => byKind(s, 'direct'));
  await settle(600);
  const noGestureVideo = await noGestureTab.evaluate(centerOf('#directo'));
  await noGestureTab.doubleClick(noGestureVideo.x, noGestureVideo.y, { alt: true });
  await settle();
  const noGestureSeen = await noGestureTab.evaluate('window.dobles');
  check(
    'con el atajo desactivado, Alt + doble clic no descarga y llega intacto a la página',
    (await gestureJobsOf(noGesture.tabId)).length === 0 && noGestureSeen.length === 1 && noGestureSeen[0].alt === true && noGestureSeen[0].anulado === false,
    { jobs: await gestureJobsOf(noGesture.tabId), seen: noGestureSeen },
  );
  const quietPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${noGesture.tabId}`));
  const tipHidden = await poll(() => quietPopup.evaluate('document.querySelector("#gesture-tip").hidden === true'), 'que el popup deje de anunciar el atajo').catch(() => false);
  check('y el popup deja de anunciarlo', tipHidden === true);
  await quietPopup.close();
  await noGestureTab.close();

  // Lo que cambie en otro sitio (aquí, volver a los valores de fábrica) se ve en la página abierta.
  await control.evaluate(`${API}.storage.local.set({ settings: { enabled: true } }).then(() => true)`);
  const restored = await poll(async () => {
    const view = await optionsView();
    return view.mode === 'Vídeo' && view.gesture === true ? view : null;
  }, 'que la página de opciones vuelva a los valores de siempre').catch((err) => ({ error: err.message }));
  check(
    'la página abierta sigue los cambios hechos en otro sitio',
    restored.container === 'MP4' && restored.quality === 'La mejor' && restored.subtitles === '' && restored.audioLangs === '',
    restored,
  );
  await options.close();

  // ---------------------------------------------------------------------------
  section('Carpeta de destino');
  const folderPage = await browser.open(browser.extensionUrl('options.html'));
  const folderView = () =>
    folderPage.evaluate(`({
      path: document.querySelector('#folder-path').textContent,
      free: document.querySelector('#folder-free').textContent,
      pick: !document.querySelector('#folder-pick').hidden,
      form: !document.querySelector('#folder-form').hidden,
      note: !document.querySelector('#folder-note').hidden,
      message: document.querySelector('#folder-message').hidden ? '' : document.querySelector('#folder-message').textContent,
      state: document.querySelector('#folder-message').dataset.state ?? '',
      recent: [...document.querySelectorAll('#folder-recent .quality')].map((key) => key.title),
      labels: [...document.querySelectorAll('#folder-recent .quality')].map((key) => key.textContent),
      busy: document.querySelector('#folder-use').disabled,
      typed: document.querySelector('#folder-input').value,
    })`);
  /** Espera a que la página termine de cambiar (o de no cambiar) la carpeta y dice cómo quedó. */
  const folderSettled = (what, ready = () => true) =>
    poll(async () => {
      const view = await folderView();
      return !view.busy && ready(view) ? view : null;
    }, what).catch((err) => ({ error: err.message }));
  const helperFolder = async () => (await send({ type: 'helper-status' })).helper?.outDir;
  const configFolder = () => JSON.parse(readFileSync(home.config, 'utf8')).outDir;
  const typeFolder = (path) =>
    folderPage.evaluate(`(() => {
      document.querySelector('#folder-input').value = ${JSON.stringify(path)};
      document.querySelector('#folder-form').requestSubmit();
      return true;
    })()`);

  const atStart = await folderSettled('la carpeta actual en las opciones', (v) => v.path === home.outDir);
  check(
    'las opciones enseñan la carpeta, el sitio que queda y las dos formas de cambiarla',
    atStart.path === home.outDir && /^(Quedan|Queda poco sitio:) \d.* libres$/.test(atStart.free) && atStart.pick && atStart.form && !atStart.note,
    atStart,
  );

  const typed = join(home.home, 'Cursos', 'Redes y sistemas');
  await typeFolder(typed);
  const afterTyping = await folderSettled('que se cambie a la carpeta escrita', (v) => v.path === typed);
  check(
    'escribir una ruta cambia la carpeta, y la crea si no existía',
    afterTyping.path === typed && afterTyping.state === 'ok' && afterTyping.message.includes('Carpeta cambiada') && afterTyping.typed === '' && existsSync(typed),
    afterTyping,
  );
  check('el ayudante la usa desde ya y la deja apuntada en su configuración', (await helperFolder()) === typed && configFolder() === typed, { helper: await helperFolder(), config: configFolder() });
  check(
    'la anterior queda a mano entre las usadas antes',
    afterTyping.recent?.includes(home.outDir) && afterTyping.labels?.includes('Videos › Offloader') && !afterTyping.recent.includes(typed),
    afterTyping,
  );

  const folderTabUrl = `${site}/index.html?carpeta=1`;
  const folderTab = await browser.open(folderTabUrl);
  const folderInfo = await candidates(folderTabUrl, 'un vídeo para la carpeta nueva', (s) => byKind(s, 'direct'));
  const before = readdirSync(home.outDir).length;
  const movedAsk = await send({ type: 'download', tabId: folderInfo.tabId, candidateId: byKind(folderInfo.state, 'direct').id, name: 'En la carpeta nueva' });
  const movedJob = movedAsk.ok ? await finished(movedAsk.jobId, 'la descarga en la carpeta nueva') : movedAsk;
  const movedFile = join(typed, 'En la carpeta nueva.mp4');
  check(
    'lo siguiente que se baja va a la carpeta nueva, y a la de antes no llega nada',
    movedJob.status === 'done' && movedJob.path === movedFile && existsSync(movedFile) && probe(movedFile).video && readdirSync(home.outDir).length === before,
    movedJob,
  );
  check('sin dejar en ella carpetas de trabajo', String(readdirSync(typed)) === 'En la carpeta nueva.mp4', readdirSync(typed));

  // Rutas que no valen: se dice por qué y la carpeta no cambia.
  const rejected = [];
  for (const [bad, why] of [
    ['Descargas/cursos', 'ruta completa'],
    [join(home.home, '.oculta', 'videos'), 'carpeta oculta'],
    ['/usr/bin', ''],
  ]) {
    await typeFolder(bad);
    const view = await folderSettled(`el rechazo de "${bad}"`, (v) => v.message !== '' && !v.message.includes('Carpeta cambiada'));
    rejected.push({ bad, state: view.state, message: view.message, expected: why, path: view.path, helper: await helperFolder() });
  }
  check(
    'una ruta relativa, una carpeta oculta o una del sistema se rechazan diciendo por qué',
    rejected.every((r) => r.state === 'warn' && r.message !== '' && r.message.includes(r.expected) && r.path === typed && r.helper === typed),
    rejected,
  );
  check('y no se crea nada en esas rutas', !existsSync(join(home.home, '.oculta')) && configFolder() === typed, configFolder());

  // El diálogo del sistema (aquí, el de mentira): se usa la carpeta que se elija.
  const chosen = join(home.home, 'Elegida con el diálogo');
  mkdirSync(chosen);
  writeFileSync(home.answer, `${chosen}\n`);
  await folderPage.evaluate('(() => { document.querySelector("#folder-pick").click(); return true; })()');
  const afterPick = await folderSettled('que se use la carpeta elegida en el diálogo', (v) => v.path === chosen);
  check(
    '"Elegir carpeta…" abre el diálogo del sistema y usa lo que se elija',
    afterPick.path === chosen && afterPick.state === 'ok' && (await helperFolder()) === chosen && configFolder() === chosen,
    afterPick,
  );
  rmSync(home.answer);
  await folderPage.evaluate('(() => { document.querySelector("#folder-pick").click(); return true; })()');
  const afterCancel = await folderSettled('que se cierre el diálogo cancelado');
  check(
    'cerrar el diálogo sin elegir no cambia nada ni se trata como un error',
    afterCancel.path === chosen && afterCancel.message === '' && (await helperFolder()) === chosen,
    afterCancel,
  );

  // Una de las usadas antes, con un clic.
  await folderPage.evaluate(`(() => {
    [...document.querySelectorAll('#folder-recent .quality')].find((key) => key.title === ${JSON.stringify(typed)}).click();
    return true;
  })()`);
  const afterRecent = await folderSettled('que se vuelva a una carpeta usada antes', (v) => v.path === typed);
  check(
    'las carpetas usadas antes se recuperan con un clic',
    afterRecent.path === typed && (await helperFolder()) === typed && afterRecent.recent?.[0] === chosen && afterRecent.recent.includes(home.outDir),
    afterRecent,
  );
  if (shots) await folderPage.screenshot(join(shots, `options-folder-${browser.name}.png`));

  // Desde el popup: la barra de abajo dice dónde se guarda y deja cambiarlo.
  const folderPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${folderInfo.tabId}`));
  const barView = () =>
    folderPopup.evaluate(`({
      hidden: document.querySelector('#folder').hidden,
      label: document.querySelector('#folder-open').textContent,
      change: document.querySelector('#folder-change').textContent,
      disabled: document.querySelector('#folder-change').disabled,
      note: document.querySelector('#folder-note').hidden ? '' : document.querySelector('#folder-note').textContent,
    })`);
  const bar = await poll(async () => {
    const view = await barView();
    return view.hidden === false ? view : null;
  }, 'la barra de la carpeta en el popup').catch((err) => ({ error: err.message }));
  check('el popup enseña la carpeta actual', bar.label === 'Cursos › Redes y sistemas' && bar.change === 'Cambiar', bar);
  const fromPopup = join(home.home, 'Desde el popup');
  mkdirSync(fromPopup);
  writeFileSync(home.answer, `${fromPopup}\n`);
  await folderPopup.evaluate('(() => { document.querySelector("#folder-change").click(); return true; })()');
  const barAfter = await poll(async () => {
    const view = await barView();
    return !view.disabled && view.label.endsWith('Desde el popup') ? view : null;
  }, 'que el popup cambie la carpeta').catch((err) => ({ error: err.message }));
  check(
    '"Cambiar" en el popup abre el diálogo y la barra pasa a la carpeta elegida',
    barAfter.label === `${basename(home.home)} › Desde el popup` && barAfter.note.includes('Carpeta cambiada') && (await helperFolder()) === fromPopup,
    barAfter,
  );
  if (shots) await folderPopup.screenshot(join(shots, `popup-folder-${browser.name}.png`));
  await folderPopup.close();
  await folderTab.close();

  // De vuelta a la carpeta del principio, para lo que queda de prueba.
  const backHome = await send({ type: 'set-folder', path: home.outDir });
  check(
    'volver a la carpeta del principio funciona, y dice cómo queda',
    backHome.ok === true && backHome.folder?.outDir === home.outDir && backHome.folder.recentDirs?.[0] === fromPopup && typeof backHome.folder.freeBytes === 'number',
    backHome,
  );
  await folderPage.close();

  // ---------------------------------------------------------------------------
  section('Peticiones que no deben colar');
  const bogus = await send({ type: 'download', tabId: index.tabId, candidateId: 'hls:https://no.existe/x.m3u8', name: 'x' });
  check('un candidato que no está en la lista se rechaza', bogus.ok === false, bogus);

  const cleared = await send({ type: 'clear-finished' });
  check('limpiar quita las terminadas', cleared.ok && (await jobs()).length === 0, await jobs());

  return summary();
}

async function runWithoutHelper(browser, site) {
  const { check, section, summary } = checker();
  section('Sin ayudante instalado');
  const control = await browser.open(browser.extensionUrl('popup.html'));
  const status = await control.evaluate(`${API}.runtime.sendMessage({ type: 'helper-status' })`);
  check('dice que el ayudante no está', status.ok && status.helper.available === false, status);

  const indexUrl = `${site}/index.html`;
  const page = await browser.open(indexUrl);
  const info = await poll(async () => {
    const found = await control.evaluate(`(async () => {
      const api = ${API};
      const tab = (await api.tabs.query({})).find((t) => (t.url ?? '').startsWith(${JSON.stringify(indexUrl)}));
      if (!tab) return null;
      const state = (await api.storage.session.get('tab:' + tab.id))['tab:' + tab.id];
      const direct = state?.candidates.find((c) => c.kind === 'direct');
      return direct ? { tabId: tab.id, candidateId: direct.id } : null;
    })()`);
    return found;
  }, 'un candidato');

  const refused = await control.evaluate(
    `${API}.runtime.sendMessage(${JSON.stringify({ type: 'download', tabId: info.tabId, candidateId: info.candidateId, name: 'x' })})`,
  );
  check('la descarga se rechaza y dice cómo arreglarlo', refused.ok === false && refused.error.includes('host/install.sh'), refused);
  const noFolder = await control.evaluate(`${API}.runtime.sendMessage({ type: 'set-folder', path: '/tmp/offloader-sin-ayudante' })`);
  check('cambiar la carpeta también, con la misma explicación', noFolder.ok === false && noFolder.error.includes('host/install.sh'), noFolder);

  const popup = await browser.open(browser.extensionUrl(`popup.html?tab=${info.tabId}`));
  const view = await poll(async () => {
    const found = await popup.evaluate(
      '(() => { const h = document.querySelector("#helper"); const b = document.querySelector("button.download"); return { hidden: h.hidden, text: h.textContent, disabled: b ? b.disabled : null }; })()',
    );
    return found.hidden === false ? found : null;
  }, 'el aviso de que falta el ayudante');
  check('el popup avisa de que falta el ayudante', view.text.includes('Falta el ayudante local') && view.text.includes('host/install.sh'), view);
  check('el botón Descargar queda desactivado', view.disabled === true, view);
  if (shots) await popup.screenshot(join(shots, `popup-no-helper-${browser.name}.png`));
  await popup.close();

  const options = await browser.open(browser.extensionUrl('options.html'));
  const facts = await poll(async () => {
    const text = await options.evaluate('document.querySelector("#helper").textContent');
    return text.includes('No está instalado') ? text : null;
  }, 'que las opciones digan que falta el ayudante').catch((err) => err.message);
  check('las opciones también dicen que falta y cómo instalarlo', facts.includes('No está instalado') && facts.includes('host/install.sh'), facts);
  const bareFolder = await options.evaluate(`({
    path: document.querySelector('#folder-path').textContent,
    pick: document.querySelector('#folder-pick').hidden,
    form: document.querySelector('#folder-form').hidden,
  })`);
  check('y no ofrecen cambiar una carpeta que aún no existe', bareFolder.path.includes('no está instalado') && bareFolder.pick && bareFolder.form, bareFolder);
  await options.evaluate('(() => { [...document.querySelectorAll("#mode .quality")].find((b) => b.textContent === "Solo audio").click(); return true; })()');
  const kept = await poll(
    () => control.evaluate(`${API}.storage.local.get('settings').then((s) => (s.settings?.mode === 'audio' ? s.settings : null))`),
    'que las opciones se guarden sin ayudante',
  ).catch((err) => ({ error: err.message }));
  check('y se pueden cambiar igual, para cuando esté', kept.mode === 'audio', kept);
  if (shots) await options.screenshot(join(shots, `options-no-helper-${browser.name}.png`));
  await options.close();
  await page.close();
  return summary();
}

/**
 * La extensión nueva con un ayudante de una versión anterior: lo que hacía entonces
 * tiene que seguir funcionando, y lo que no sabe hacer se ofrece apagado y explicando
 * por qué, en vez de pedírselo a un programa que lo ignoraría y bajaría otra cosa.
 */
async function runOldHelper(browser, site, home, old) {
  const { check, section, summary } = checker();
  section(`Con el ayudante de una versión anterior (${old.version})`);
  const knows = (feature) => old.features.includes(feature);
  const control = await browser.open(browser.extensionUrl('popup.html'));
  const send = (request) => control.evaluate(`${API}.runtime.sendMessage(${JSON.stringify(request)})`);
  const finished = (jobId, what) =>
    poll(
      async () => {
        const all = await control.evaluate(`${API}.storage.session.get('downloads').then((s) => s.downloads ?? [])`);
        const mine = all.find((j) => j.id === jobId);
        return mine && ['done', 'error', 'cancelled'].includes(mine.status) ? mine : null;
      },
      what,
      { timeout: 60000, interval: 250 },
    ).catch((err) => ({ error: err.message }));
  const status = await send({ type: 'helper-status' });
  check(
    `responde como siempre: versión ${old.version}, anunciando solo lo que sabía hacer`,
    status.ok && status.helper.available === true && status.helper.version === old.version && String(status.helper.features ?? []) === String(old.features),
    status,
  );

  // Con las opciones cambiadas: a cada ayudante solo se le manda lo que anuncia.
  await control.evaluate(`${API}.storage.local.set({ settings: { container: 'mkv', subtitles: ['es'], audioLangs: ['en'] } }).then(() => true)`);

  const indexUrl = `${site}/index.html?antiguo=1`;
  const page = await browser.open(indexUrl);
  const info = await poll(async () => {
    const found = await control.evaluate(`(async () => {
      const api = ${API};
      const tab = (await api.tabs.query({})).find((t) => (t.url ?? '').startsWith(${JSON.stringify(indexUrl)}));
      if (!tab) return null;
      const state = (await api.storage.session.get('tab:' + tab.id))['tab:' + tab.id];
      const hls = state?.candidates.find((c) => c.kind === 'hls' && c.manifest);
      return hls ? { tabId: tab.id, candidateId: hls.id } : null;
    })()`);
    return found;
  }, 'el HLS con el ayudante antiguo');

  const started = await send({ type: 'download', tabId: info.tabId, candidateId: info.candidateId, name: 'Con ayudante antiguo', maxHeight: 180 });
  const job = started.ok ? await finished(started.jobId, 'la descarga con el ayudante antiguo') : started;
  // El contenedor solo se le pide a quien dice saber de contenedores.
  const file = join(home.outDir, `Con ayudante antiguo.${knows('container') ? 'mkv' : 'mp4'}`);
  check(
    knows('container') ? 'descargar vídeo sigue funcionando, y en MKV porque este ya sabía' : 'descargar vídeo sigue funcionando, en MP4 como entonces',
    job.status === 'done' && job.path === file,
    job,
  );
  if (existsSync(file)) {
    const p = probe(file);
    check('con la calidad pedida y el vídeo entero', p.video && p.audio && p.height === 180 && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo existe', false, existsSync(home.outDir) ? readdirSync(home.outDir) : 'sin carpeta');
  }

  const audioAsk = await send({ type: 'download', tabId: info.tabId, candidateId: info.candidateId, name: 'Audio con ayudante antiguo', mode: 'audio' });
  if (knows('audio')) {
    const audioJob = audioAsk.ok ? await finished(audioAsk.jobId, 'el audio con el ayudante antiguo') : audioAsk;
    check('solo audio sigue funcionando, porque este ya sabía', audioJob.status === 'done' && /\.mp3$/.test(audioJob.path ?? ''), audioJob);
  } else {
    check('pedir solo audio se rechaza diciendo que hay que actualizar el ayudante', audioAsk.ok === false && audioAsk.error.includes('versión anterior'), audioAsk);
    check('y no baja el vídeo en su lugar', !readdirSync(home.outDir).some((f) => f.startsWith('Audio con ayudante antiguo')), readdirSync(home.outDir));
  }

  const popup = await browser.open(browser.extensionUrl(`popup.html?tab=${info.tabId}`));
  const view = await poll(async () => {
    const found = await popup.evaluate(`(() => {
      const banner = document.querySelector('#helper');
      const row = document.querySelector('.candidate[data-kind="hls"]');
      const audio = row?.querySelector('.quality[data-choice="audio"]');
      const button = row?.querySelector('button.download');
      if (!audio || !button || banner.hidden) return null;
      return {
        state: banner.dataset.state,
        banner: banner.textContent,
        audioDisabled: audio.disabled,
        why: audio.title,
        download: button.disabled,
        folder: document.querySelector('#folder').hidden,
        folderLabel: document.querySelector('#folder-open').textContent,
        change: document.querySelector('#folder-change').hidden,
      };
    })()`);
    return found;
  }, 'el aviso de ayudante antiguo en el popup').catch((err) => ({ error: err.message }));
  check(
    'el popup avisa de que el ayudante es antiguo y dice qué le falta, ni más ni menos',
    view.state === 'outdated' &&
      view.banner?.includes(`versión anterior (${old.version})`) &&
      view.banner.includes('elegir la carpeta') &&
      view.banner.includes('presentaciones y documentos') &&
      view.banner.includes('solo audio') === !knows('audio'),
    view,
  );
  if (knows('audio')) check('la tecla "Audio" sigue activa', view.audioDisabled === false, view);
  else check('la tecla "Audio" sale apagada y dice por qué', view.audioDisabled === true && view.why?.includes('Actualízalo'), view);
  check('"Descargar" sigue activo', view.download === false, view);
  check('enseña la carpeta donde guarda, pero no ofrece cambiarla', view.folder === false && view.folderLabel === 'Videos › Offloader' && view.change === true, view);
  if (shots) await popup.screenshot(join(shots, `popup-old-helper-${old.version}-${browser.name}.png`));
  await popup.close();

  const options = await browser.open(browser.extensionUrl('options.html'));
  const note = await poll(async () => {
    const found = await options.evaluate('(() => { const n = document.querySelector("#outdated"); return n.hidden ? null : n.textContent; })()');
    return found;
  }, 'el aviso de ayudante antiguo en las opciones').catch((err) => err.message);
  check(
    'las opciones dicen qué no funcionará hasta actualizarlo',
    note.includes('versión anterior') && note.includes('elegir la carpeta') && note.includes('solo audio') === !knows('audio'),
    note,
  );
  const folder = await options.evaluate(`({
    path: document.querySelector('#folder-path').textContent,
    pick: document.querySelector('#folder-pick').hidden,
    form: document.querySelector('#folder-form').hidden,
    note: document.querySelector('#folder-note').hidden ? '' : document.querySelector('#folder-note').textContent,
  })`);
  check(
    'y que con este la carpeta solo se cambia a mano, diciendo dónde',
    folder.path === home.outDir && folder.pick && folder.form && folder.note.includes('no sabe cambiar de carpeta') && folder.note.includes('~/.config/offloader/config.json'),
    folder,
  );
  await options.close();
  const noFolder = await send({ type: 'set-folder', path: join(home.home, 'Otra') });
  check('pedírselo se rechaza sin tocar nada', noFolder.ok === false && noFolder.error.includes('No se puede cambiar la carpeta') && !existsSync(join(home.home, 'Otra')), noFolder);
  await page.close();

  // Documentos: se ven, pero este ayudante no sabe guardarlos.
  const docsUrl = `${site}/docs.html?antiguo=1`;
  const docsPage = await browser.open(docsUrl);
  const docsInfo = await poll(async () => {
    const found = await control.evaluate(`(async () => {
      const api = ${API};
      const tab = (await api.tabs.query({})).find((t) => (t.url ?? '').startsWith(${JSON.stringify(docsUrl)}));
      if (!tab) return null;
      const state = (await api.storage.session.get('tab:' + tab.id))['tab:' + tab.id];
      const docs = (state?.candidates ?? []).filter((c) => c.kind === 'doc');
      return docs.length === 6 ? { tabId: tab.id, ids: docs.map((c) => c.id) } : null;
    })()`);
    return found;
  }, 'los documentos con el ayudante antiguo');
  const noDoc = await send({ type: 'download', tabId: docsInfo.tabId, candidateId: docsInfo.ids[0], name: 'x' });
  const noDocs = await send({ type: 'download-docs', tabId: docsInfo.tabId, candidateIds: docsInfo.ids });
  check(
    'guardar un documento, o todos, se rechaza diciendo que hay que actualizar el ayudante',
    noDoc.ok === false && noDoc.error.includes('presentaciones ni documentos') && noDocs.ok === false,
    { noDoc, noDocs },
  );
  const docsPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${docsInfo.tabId}`));
  const docsView = await poll(async () => {
    const found = await docsPopup.evaluate(`(() => {
      const notice = document.querySelector('#docs-helper');
      const buttons = [...document.querySelectorAll('#doc-list button.download')];
      if (notice.hidden || buttons.length !== 6) return null;
      return { tab: document.body.dataset.tab, notice: notice.textContent, disabled: buttons.every((b) => b.disabled), all: document.querySelector('#docs-all').disabled };
    })()`);
    return found;
  }, 'el aviso de documentos con el ayudante antiguo').catch((err) => ({ error: err.message }));
  check(
    'el popup los lista, apagados, y dice por qué',
    docsView.tab === 'docs' && docsView.notice?.includes('no sabe guardar documentos') && docsView.disabled === true && docsView.all === true,
    docsView,
  );
  check('y no se ha guardado ninguno', !readdirSync(home.outDir).some((f) => /\.(pdf|pptx)$/.test(f)), readdirSync(home.outDir));
  if (shots) await docsPopup.screenshot(join(shots, `popup-old-helper-docs-${old.version}-${browser.name}.png`));
  await docsPopup.close();
  await docsPage.close();

  // Una película con dos idiomas: baja, con la pista por defecto, y las teclas de idioma salen apagadas.
  const multiUrl = `${site}/multi.html?antiguo=1`;
  const multiPage = await browser.open(multiUrl);
  const multi = await poll(async () => {
    const found = await control.evaluate(`(async () => {
      const api = ${API};
      const tab = (await api.tabs.query({})).find((t) => (t.url ?? '').startsWith(${JSON.stringify(multiUrl)}));
      if (!tab) return null;
      const state = (await api.storage.session.get('tab:' + tab.id))['tab:' + tab.id];
      const hls = state?.candidates.find((c) => c.kind === 'hls' && c.manifest?.audioLangs);
      return hls ? { tabId: tab.id, candidateId: hls.id } : null;
    })()`);
    return found;
  }, 'la película con el ayudante antiguo');
  const multiPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${multi.tabId}`));
  // Hasta que el ayudante contesta, el popup no sabe que es antiguo: se espera a su aviso.
  const langs = await poll(async () => {
    const keys = await multiPopup.evaluate(`(() => {
      if (document.querySelector('#helper').hidden) return [];
      return [...document.querySelectorAll('.candidate[data-kind="hls"] .lang')].map((k) => [k.dataset.lang, k.disabled, k.title]);
    })()`);
    return keys.length === 2 ? keys : null;
  }, 'las teclas de idioma con el ayudante antiguo').catch((err) => ({ error: err.message }));
  check(
    'las teclas de idioma salen apagadas y dicen por qué',
    Array.isArray(langs) && langs.every(([, disabled, title]) => disabled === true && title.includes('Actualízalo')),
    langs,
  );
  await multiPopup.close();
  const movieAsk = await send({ type: 'download', tabId: multi.tabId, candidateId: multi.candidateId, name: 'Pelicula con ayudante antiguo', audioLang: 'en' });
  const movieJob = movieAsk.ok ? await finished(movieAsk.jobId, 'la película con el ayudante antiguo') : movieAsk;
  check('y la película baja igual, con su pista por defecto', movieJob.status === 'done' && String(probe(movieJob.path).rates) === '44100', movieJob);
  await multiPage.close();
  return summary();
}

for (const old of OLD_HELPERS) {
  try {
    old.code = execFileSync('git', ['show', old.source], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // Copia sin historial (un zip de fuentes, un clon superficial): se avisa más abajo.
  }
}

const { server, url: site, requests } = await startServer(0);
const results = {};
for (const name of targets) {
  console.log(`\n══════ ${name} ══════`);
  try {
    const home = fakeHome(true);
    const withHelper = await withBrowser(name, home, (browser) => runDownloads(browser, site, home, requests));
    const bare = fakeHome(false);
    const withoutHelper = await withBrowser(name, bare, (browser) => runWithoutHelper(browser, site));
    let withOldHelpers = true;
    for (const old of OLD_HELPERS) {
      if (!old.code) {
        console.log(`\n  · el ayudante ${old.version} no está en el historial de git de esta copia: no se prueba la compatibilidad`);
        continue;
      }
      const oldHome = fakeHome(true, { oldHelper: old.code });
      const fine = await withBrowser(name, oldHome, (browser) => runOldHelper(browser, site, oldHome, old));
      withOldHelpers = withOldHelpers && fine;
    }
    results[name] = withHelper && withoutHelper && withOldHelpers;
  } catch (err) {
    results[name] = false;
    console.error(`\nFALLO en ${name}: ${err.message}`);
  }
}
server.close();

console.log(`\nResultado: ${targets.map((name) => `${name} ${results[name] ? 'bien' : 'MAL'}`).join(' · ')}`);
process.exit(targets.every((name) => results[name]) ? 0 : 1);
