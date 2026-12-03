// Prueba de integración de las descargas: extensión + ayudante local + yt-dlp,
// en Firefox y Chromium headless, contra el servidor de test/fixtures.
//
// El ayudante se registra en una carpeta personal desechable (HOME falso), así
// que la prueba no toca la instalación real ni depende de ella.
//
//   npm run test:integration                    detección y descargas, los dos navegadores
//   node test/integration/download.mjs firefox  solo descargas en uno (necesita "npm run build")
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
function fakeHome(installHelper) {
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
  await page.close();
  return summary();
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
    results[name] = withHelper && withoutHelper;
  } catch (err) {
    results[name] = false;
    console.error(`\nFALLO en ${name}: ${err.message}`);
  }
}
server.close();

console.log(`\nResultado: ${targets.map((name) => `${name} ${results[name] ? 'bien' : 'MAL'}`).join(' · ')}`);
process.exit(targets.every((name) => results[name]) ? 0 : 1);
