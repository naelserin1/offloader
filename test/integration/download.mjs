// Prueba de integración de las descargas: extensión + ayudante local + yt-dlp,
// en Firefox y Chromium headless, contra el servidor de test/fixtures.
//
// El ayudante se registra en una carpeta personal desechable (HOME falso), así
// que la prueba no toca la instalación real ni depende de ella.
//
//   npm run test:integration                    detección y descargas, los dos navegadores
//   node test/integration/download.mjs firefox  solo descargas en uno (necesita "npm run build")
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
// El ayudante tal como se publicó en la 0.1.0. Quien instaló aquel y recibe la
// extensión nueva tiene que poder seguir descargando: se prueba con el de verdad.
const OLD_HELPER = 'd895bf8:host/offloader_host.py';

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
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    OFFLOADER_TMP: privateDir,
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
  return { home, outDir: join(home, 'Videos/Offloader'), cookieDir: join(privateDir, 'offloader'), prepare };
}

/** Pistas, altura y duración de un archivo de vídeo. Falla si ffprobe no lo entiende. */
function probe(file) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,height:format=duration', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  const info = JSON.parse(out);
  const video = info.streams.find((s) => s.codec_type === 'video');
  return {
    video: Boolean(video),
    audio: info.streams.some((s) => s.codec_type === 'audio'),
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
    status.helper?.version === '0.2.0' &&
      status.helper.platform === 'linux' &&
      ['audio', 'container', 'subtitles'].every((feature) => status.helper.features?.includes(feature)),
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
    initial.mode === 'Vídeo' && initial.quality === 'La mejor' && initial.container === 'MP4' && initial.audio === 'MP3' && initial.subtitles === '' && initial.gesture === true,
    initial,
  );
  const helperFacts = await options.evaluate('document.querySelector("#helper").textContent + " " + document.querySelector("#folder-note").textContent');
  check(
    'dice cómo está el ayudante, dónde guarda y dónde se cambia',
    helperFacts.includes('Instalado, versión 0.2.0 (Linux)') && helperFacts.includes(home.outDir) && helperFacts.includes('~/.config/offloader/config.json'),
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
  check('la página abierta sigue los cambios hechos en otro sitio', restored.container === 'MP4' && restored.quality === 'La mejor' && restored.subtitles === '', restored);
  await options.close();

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
 * La extensión nueva con el ayudante de la 0.1.0: lo que hacía antes tiene que
 * seguir funcionando, y lo nuevo se ofrece apagado y explicando por qué, en vez
 * de pedirlo a un programa que lo ignoraría y bajaría otra cosa.
 */
async function runOldHelper(browser, site, home) {
  const { check, section, summary } = checker();
  section('Con el ayudante de la versión anterior (0.1.0)');
  const control = await browser.open(browser.extensionUrl('popup.html'));
  const send = (request) => control.evaluate(`${API}.runtime.sendMessage(${JSON.stringify(request)})`);
  const status = await send({ type: 'helper-status' });
  check(
    'responde como siempre: versión 0.1.0, sin anunciar funciones nuevas',
    status.ok && status.helper.available === true && status.helper.version === '0.1.0' && (status.helper.features ?? []).length === 0,
    status,
  );

  // Con las opciones nuevas cambiadas: a este ayudante no se le pueden mandar.
  await control.evaluate(`${API}.storage.local.set({ settings: { container: 'mkv', subtitles: ['es'] } }).then(() => true)`);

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
  const job = started.ok
    ? await poll(
        async () => {
          const all = await control.evaluate(`${API}.storage.session.get('downloads').then((s) => s.downloads ?? [])`);
          const mine = all.find((j) => j.id === started.jobId);
          return mine && ['done', 'error', 'cancelled'].includes(mine.status) ? mine : null;
        },
        'la descarga con el ayudante antiguo',
        { timeout: 60000, interval: 250 },
      ).catch((err) => ({ error: err.message }))
    : started;
  const file = join(home.outDir, 'Con ayudante antiguo.mp4');
  check('descargar vídeo sigue funcionando, en MP4 como entonces', job.status === 'done' && job.path === file, job);
  if (existsSync(file)) {
    const p = probe(file);
    check('con la calidad pedida y el vídeo entero', p.video && p.audio && p.height === 180 && Math.abs(p.duration - 6) < 0.6, p);
  } else {
    check('el archivo existe', false, existsSync(home.outDir) ? readdirSync(home.outDir) : 'sin carpeta');
  }

  const refused = await send({ type: 'download', tabId: info.tabId, candidateId: info.candidateId, name: 'Audio imposible', mode: 'audio' });
  check('pedir solo audio se rechaza diciendo que hay que actualizar el ayudante', refused.ok === false && refused.error.includes('versión anterior'), refused);
  check('y no baja el vídeo en su lugar', !readdirSync(home.outDir).some((f) => f.startsWith('Audio imposible')), readdirSync(home.outDir));

  const popup = await browser.open(browser.extensionUrl(`popup.html?tab=${info.tabId}`));
  const view = await poll(async () => {
    const found = await popup.evaluate(`(() => {
      const banner = document.querySelector('#helper');
      const row = document.querySelector('.candidate[data-kind="hls"]');
      const audio = row?.querySelector('.quality[data-choice="audio"]');
      const button = row?.querySelector('button.download');
      if (!audio || !button || banner.hidden) return null;
      return { state: banner.dataset.state, banner: banner.textContent, audioDisabled: audio.disabled, why: audio.title, download: button.disabled };
    })()`);
    return found;
  }, 'el aviso de ayudante antiguo en el popup').catch((err) => ({ error: err.message }));
  check('el popup avisa de que el ayudante es antiguo', view.state === 'outdated' && view.banner?.includes('versión anterior'), view);
  check('la tecla "Audio" sale apagada y dice por qué', view.audioDisabled === true && view.why?.includes('Actualízalo'), view);
  check('"Descargar" sigue activo', view.download === false, view);
  if (shots) await popup.screenshot(join(shots, `popup-old-helper-${browser.name}.png`));
  await popup.close();

  const options = await browser.open(browser.extensionUrl('options.html'));
  const note = await poll(async () => {
    const found = await options.evaluate('(() => { const n = document.querySelector("#outdated"); return n.hidden ? null : n.textContent; })()');
    return found;
  }, 'el aviso de ayudante antiguo en las opciones').catch((err) => err.message);
  check('las opciones dicen qué no funcionará hasta actualizarlo', note.includes('versión anterior') && note.includes('solo audio'), note);
  await options.close();
  await page.close();
  return summary();
}

let oldHelperSource = null;
try {
  oldHelperSource = execFileSync('git', ['show', OLD_HELPER], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
} catch {
  // Copia sin historial (un zip de fuentes, un clon superficial): se avisa más abajo.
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
    let withOldHelper = true;
    if (oldHelperSource) {
      const old = fakeHome(true, { oldHelper: oldHelperSource });
      withOldHelper = await withBrowser(name, old, (browser) => runOldHelper(browser, site, old));
    } else {
      console.log('\n  · el ayudante 0.1.0 no está en el historial de git de esta copia: no se prueba la compatibilidad');
    }
    results[name] = withHelper && withoutHelper && withOldHelper;
  } catch (err) {
    results[name] = false;
    console.error(`\nFALLO en ${name}: ${err.message}`);
  }
}
server.close();

console.log(`\nResultado: ${targets.map((name) => `${name} ${results[name] ? 'bien' : 'MAL'}`).join(' · ')}`);
process.exit(targets.every((name) => results[name]) ? 0 : 1);
