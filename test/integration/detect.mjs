// Prueba de integración de la detección: carga la extensión compilada en
// Firefox y en Chromium (headless), abre las páginas de test/fixtures y
// comprueba qué ve.
//
//   npm run test:integration                 los dos navegadores
//   node test/integration/detect.mjs firefox   solo uno (necesita "npm run build" antes)
//
// Antes, una vez: scripts/make-fixtures.sh
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../scripts/serve-fixtures.mjs';
import { LAUNCHERS, checker, poll } from './harness.mjs';

const media = fileURLToPath(new URL('../fixtures/media/clip.mp4', import.meta.url));
if (!existsSync(media)) {
  console.error('Faltan los vídeos de prueba. Ejecuta antes: scripts/make-fixtures.sh');
  process.exit(2);
}

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !(name in LAUNCHERS));
if (unknown.length > 0) {
  console.error(`Navegador desconocido: ${unknown.join(', ')}. Opciones: ${Object.keys(LAUNCHERS).join(', ')}`);
  process.exit(2);
}
const targets = requested.length > 0 ? requested : Object.keys(LAUNCHERS);
const shots = process.env.SCREENSHOT_DIR;

/** API de la extensión dentro de una de sus páginas, se llame `browser` o `chrome`. */
const API = '(globalThis.browser ?? globalThis.chrome)';

async function run(browser, site) {
  const { check, section, summary } = checker();

  // Una página de la propia extensión, para consultar sus APIs.
  const control = await browser.open(browser.extensionUrl('popup.html'));

  const tabInfo = (pageUrl) =>
    control.evaluate(`(async () => {
      const api = ${API};
      const tabs = await api.tabs.query({});
      const tab = tabs.find((t) => (t.url ?? '').startsWith(${JSON.stringify(pageUrl)}));
      if (!tab) return null;
      const key = 'tab:' + tab.id;
      const state = (await api.storage.session.get(key))[key] ?? null;
      return { tabId: tab.id, state, badge: await api.action.getBadgeText({ tabId: tab.id }) };
    })()`);

  const waitFor = (pageUrl, what, ready) =>
    poll(async () => {
      const info = await tabInfo(pageUrl);
      return info?.state && ready(info.state, info) ? info : null;
    }, what);

  const byKind = (state, kind) => state.candidates.filter((c) => c.kind === kind);
  const heights = (candidate) => candidate?.manifest?.variants.map((v) => v.height);
  const popupText = (popup, needle) =>
    poll(async () => {
      // textContent y no innerText: las etiquetas van en mayúsculas por CSS.
      const text = await popup.evaluate('document.querySelector("#app").textContent');
      return text.includes(needle) ? text : null;
    }, `que el popup muestre "${needle}"`);

  // ---------------------------------------------------------------------------
  section('Página con MP4 directo, HLS y DASH en un iframe');
  const indexUrl = `${site}/index.html`;
  const page = await browser.open(indexUrl);
  const index = await waitFor(
    indexUrl,
    'los tres candidatos con sus manifiestos leídos',
    (s) =>
      byKind(s, 'direct').length === 1 &&
      byKind(s, 'hls').length === 1 &&
      byKind(s, 'hls')[0].manifest &&
      byKind(s, 'dash')[0]?.manifest &&
      s.frames['0']?.videoCount === 1,
  );
  {
    const s = index.state;
    const [direct] = byKind(s, 'direct');
    const [hls] = byKind(s, 'hls');
    const [dash] = byKind(s, 'dash');

    check('hay exactamente 3 candidatos', s.candidates.length === 3, s.candidates.map((c) => c.url));
    check('el contador del icono marca 3', index.badge === '3', index.badge);
    check('recuerda la URL de la página', s.pageUrl === indexUrl, s.pageUrl);

    check('MP4: visto en red, en el frame principal', direct.source === 'network' && direct.frameId === 0, direct);
    check('MP4: tamaño total conocido', direct.size > 256 * 1024, direct.size);
    check('MP4: guarda el Referer de la página', direct.headers?.referer === indexUrl, direct.headers);

    check('HLS: solo queda la lista maestra', hls.url.endsWith('/master.m3u8'), hls.url);
    check('HLS: es maestra con 360p y 180p', hls.manifest.playlistType === 'master' && String(heights(hls)) === '360,180', hls.manifest);
    check('HLS: sin DRM ni cifrado', hls.manifest.drm.length === 0 && !hls.manifest.encryption, hls.manifest);

    check('DASH: atribuido al iframe', dash.frameId !== 0, dash.frameId);
    check('DASH: calidades leídas del MPD', String(heights(dash)) === '360', dash.manifest);
    check('DASH: Referer del iframe', dash.headers?.referer === `${site}/frame.html`, dash.headers);

    check('no cuenta segmentos como vídeos', !s.candidates.some((c) => /\.(ts|m4s)$/.test(c.url)));
    check('no ve DRM', s.drmSignals.length === 0, s.drmSignals);
  }

  // ---------------------------------------------------------------------------
  section('Popup de esa pestaña');
  const popup = await browser.open(browser.extensionUrl(`popup.html?tab=${index.tabId}`));
  const listText = await popupText(popup, 'DASH');
  check('lista los tres tipos', ['HLS', 'DASH', 'Archivo'].every((label) => listText.includes(label)), listText);
  const qualityKeys = await popup.evaluate(
    `[...document.querySelectorAll('.candidate[data-kind="hls"] .quality')].map((k) => [k.textContent, k.getAttribute('aria-pressed')])`,
  );
  check(
    'enseña las calidades como teclas, con "Mejor" elegida, y "Audio" al final',
    JSON.stringify(qualityKeys) === JSON.stringify([['Mejor', 'true'], ['360p', 'false'], ['180p', 'false'], ['Audio', 'false']]),
    qualityKeys,
  );
  check('dice cuál está en un iframe', listText.includes('en un iframe'), listText);
  const header = await popup.evaluate(`({
    power: document.body.dataset.power,
    pressed: document.querySelector('#power').getAttribute('aria-checked'),
    label: document.querySelector('#power-label').textContent,
    status: document.querySelector('#status').textContent,
    tab: document.body.dataset.tab,
    videos: document.querySelector('#count-videos').textContent,
  })`);
  check(
    'el interruptor está encendido y la pestaña Vídeos cuenta 3',
    header.power === 'on' && header.pressed === 'true' && header.label === 'Encendido' && header.tab === 'videos' && header.videos === '3' && header.status === '3 vídeos en esta pestaña',
    header,
  );
  const sealList = await poll(async () => {
    const found = await popup.evaluate('[...document.querySelectorAll("#shield-list li strong")].map((s) => s.textContent)');
    return found.length >= 3 ? found : null;
  }, 'la lista de seguridad');
  check('la pestaña Seguridad lista las protecciones', ['Sesión acotada', 'Respeta el DRM', 'Sin telemetría'].every((s) => sealList.includes(s)), sealList);
  await popup.evaluate('document.querySelector(".tab[data-tab=security]").click()');
  const securityTab = await popup.evaluate(`({
    tab: document.body.dataset.tab,
    visible: getComputedStyle(document.querySelector('.panel[data-panel=security]')).display,
    videos: getComputedStyle(document.querySelector('.panel[data-panel=videos]')).display,
  })`);
  check('las pestañas cambian de panel', securityTab.tab === 'security' && securityTab.visible === 'block' && securityTab.videos === 'none', securityTab);
  if (shots) await popup.screenshot(join(shots, `popup-security-${browser.name}.png`));
  await popup.evaluate('document.querySelector(".tab[data-tab=videos]").click()');
  // La inspección de frames y el recuento de peticiones llegan un momento después de abrir.
  const diagnostic = await poll(async () => {
    const text = await popup.evaluate('document.querySelector("#diagnostic").textContent');
    return text.includes('Frames inspeccionados') && !text.includes('Peticiones vistas: 0') ? text : null;
  }, 'el diagnóstico completo');
  check('el diagnóstico resume la pestaña', diagnostic.includes('Candidatos: 3') && diagnostic.includes('DRM: no detectado'), diagnostic);
  check('dice que tiene permiso', diagnostic.includes('Permiso para todos los sitios: sí'), diagnostic);
  check('inspecciona los dos frames', diagnostic.includes('Frames inspeccionados: 2'), diagnostic);
  check(
    'frame principal: content script, un <video> y su iframe',
    /- principal · 127\.0\.0\.1:\d+ · content script sí · <video>: 1 \(http[^)]*\) · iframes: 127\.0\.0\.1:\d+/.test(diagnostic),
    diagnostic,
  );
  check('frame hijo: sin <video>', /- iframe · 127\.0\.0\.1:\d+ · content script sí · <video>: 0/.test(diagnostic), diagnostic);
  check('cuenta las peticiones por tipo, sin rutas', /\d+ × xmlhttprequest · 127\.0\.0\.1:\d+ · application\/vnd\.apple\.mpegurl · \.m3u8/.test(diagnostic), diagnostic);
  check('el recuento no filtra rutas', !diagnostic.includes('v0_000') && !diagnostic.includes('init-stream'), diagnostic);
  if (shots) await popup.screenshot(join(shots, `popup-index-${browser.name}.png`));
  await popup.close();

  // ---------------------------------------------------------------------------
  section('Apagar y encender');
  const switchPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${index.tabId}`));
  await popupText(switchPopup, 'DASH');
  const headerColor = () => switchPopup.evaluate('getComputedStyle(document.querySelector(".top")).backgroundColor');
  const onColor = await headerColor();
  await switchPopup.evaluate('document.querySelector("#power").click()');
  const off = await poll(async () => {
    const view = await switchPopup.evaluate(`({
      power: document.body.dataset.power,
      status: document.querySelector('#status').textContent,
      offPanel: !document.querySelector('#off-panel').hidden,
      live: !document.querySelector('#live').hidden,
      label: document.querySelector('#power-label').textContent,
      seals: [...document.querySelectorAll('#shield-list li strong')].map((s) => s.textContent),
    })`);
    const stored = await control.evaluate(`(async () => {
      const api = ${API};
      const session = await api.storage.session.get(null);
      return {
        tabKeys: Object.keys(session).filter((k) => k.startsWith('tab:')),
        enabled: (await api.storage.local.get('settings')).settings?.enabled,
        badge: await api.action.getBadgeText({ tabId: ${index.tabId} }),
        title: await api.action.getTitle({ tabId: ${index.tabId} }),
      };
    })()`);
    return view.power === 'off' && stored.enabled === false && stored.tabKeys.length === 0 ? { view, stored } : null;
  }, 'que se apague y borre lo visto');
  check('el popup se muestra apagado', off.view.offPanel && !off.view.live && off.view.status === 'Apagado' && off.view.label === 'Apagado', off.view);
  check('el panel de seguridad dice que está apagado', String(off.view.seals) === 'Apagado', off.view.seals);
  check('se borra lo que había visto y el contador', off.stored.tabKeys.length === 0 && off.stored.badge === '', off.stored);
  check('el icono lo dice', off.stored.title === 'Offloader — apagado', off.stored.title);
  // Se espera a que acabe la transición para medir (y fotografiar) el estado final:
  // dos lecturas seguidas iguales.
  let previous = '';
  const offColor = await poll(async () => {
    const now = await headerColor();
    const settled = now === previous;
    previous = now;
    return settled ? now : null;
  }, 'el color final de la cabecera', { interval: 200 });
  check('apagado, la cabecera pierde el color de la marca', offColor !== onColor, { onColor, offColor });
  if (shots) await switchPopup.screenshot(join(shots, `popup-off-${browser.name}.png`));

  // Apagado, una página con vídeos no deja rastro.
  const silentPage = await browser.open(`${site}/index.html?apagado=1`);
  await new Promise((done) => setTimeout(done, 2500));
  const whileOff = await control.evaluate(
    `${API}.storage.session.get(null).then((all) => Object.keys(all).filter((k) => k.startsWith('tab:')))`,
  );
  check('apagado no apunta nada de una página nueva', whileOff.length === 0, whileOff);
  await silentPage.close();

  await switchPopup.evaluate('document.querySelector("#power-on").click()');
  await poll(async () => (await switchPopup.evaluate('document.body.dataset.power')) === 'on', 'que se encienda');
  await switchPopup.close();
  await page.evaluate('location.reload()');
  const backOn = await waitFor(
    indexUrl,
    'que vuelva a detectar tras encender y recargar',
    (s) => byKind(s, 'hls')[0]?.manifest && byKind(s, 'dash')[0]?.manifest && byKind(s, 'direct').length === 1,
  );
  check('encendido de nuevo, vuelve a detectar los tres', backOn.state.candidates.length === 3 && backOn.badge === '3', backOn.badge);

  // ---------------------------------------------------------------------------
  section('Navegación de SPA en la misma pestaña (pushState)');
  await page.evaluate('history.pushState({}, "", "/index.html?leccion=2")');
  const lesson2 = await waitFor(
    indexUrl,
    'que la lista se reinicie y el DOM se vuelva a declarar',
    (s) => s.pageUrl.endsWith('?leccion=2') && s.candidates.length === 1,
  );
  {
    const [only] = lesson2.state.candidates;
    check('se vacía lo de la lección anterior', !lesson2.state.candidates.some((c) => c.kind === 'hls' || c.kind === 'dash'));
    check('el <video> que sigue en la página se vuelve a declarar', only.kind === 'direct' && only.source === 'dom', only);
    check('el contador baja a 1', lesson2.badge === '1', lesson2.badge);
  }
  await page.close();

  // ---------------------------------------------------------------------------
  section('Reproductor de terceros incrustado');
  const embedUrl = `${site}/embed.html`;
  const embedPage = await browser.open(embedUrl);
  const embed = await waitFor(embedUrl, 'el iframe del reproductor', (s) => byKind(s, 'embed').length === 1);
  {
    const [c] = byKind(embed.state, 'embed');
    check('reconoce el reproductor', c.provider === 'vimeo' && c.url === 'https://player.vimeo.com/video/123456789', c);
    check('guarda la página del curso como Referer', c.headers?.referer === embedUrl, c.headers);
  }
  await embedPage.close();

  // ---------------------------------------------------------------------------
  section('Página con DRM');
  const drmUrl = `${site}/drm.html`;
  const drmPage = await browser.open(drmUrl);
  const drm = await waitFor(
    drmUrl,
    'las dos señales de DRM',
    (s) => s.drmSignals.length > 0 && byKind(s, 'hls')[0]?.manifest,
  );
  {
    const [hls] = byKind(drm.state, 'hls');
    check('el evento encrypted identifica Widevine', String(drm.state.drmSignals) === 'widevine', drm.state.drmSignals);
    check('el manifiesto identifica FairPlay', String(hls.manifest.drm) === 'fairplay', hls.manifest);
  }
  const drmPopup = await browser.open(browser.extensionUrl(`popup.html?tab=${drm.tabId}`));
  const drmText = await popupText(drmPopup, 'DRM');
  check('el popup avisa de que la página usa DRM', drmText.includes('Esta página usa DRM (Widevine, FairPlay)'), drmText);
  check('marca el candidato como no descargable', drmText.includes('Protegido con DRM (FairPlay): no se puede descargar'), drmText);
  if (shots) await drmPopup.screenshot(join(shots, `popup-drm-${browser.name}.png`));
  await drmPopup.close();
  await drmPage.close();

  // ---------------------------------------------------------------------------
  section('Vídeo en la página sin origen visible');
  const mseUrl = `${site}/mse.html`;
  const msePage = await browser.open(mseUrl);
  const mse = await waitFor(mseUrl, 'que el content script declare el vídeo', (s) => s.frames['0']?.mseCount === 1);
  check('no inventa candidatos', mse.state.candidates.length === 0, mse.state.candidates);
  const msePopup = await browser.open(browser.extensionUrl(`popup.html?tab=${mse.tabId}`));
  const hint = await poll(async () => {
    const found = await msePopup.evaluate(
      '(() => { const e = document.querySelector(".empty"); return e ? { kind: e.dataset.hint, text: e.innerText } : null; })()',
    );
    return found?.kind === 'reload' ? found : null;
  }, 'el aviso de recargar').catch((err) => ({ error: err.message }));
  check('el popup pide recargar la página', hint.kind === 'reload' && hint.text.includes('Recarga la página (F5)'), hint);
  const mseDiagnostic = await poll(async () => {
    const text = await msePopup.evaluate('document.querySelector("#diagnostic").textContent');
    return text.includes('Frames inspeccionados') ? text : null;
  }, 'el diagnóstico de la página sin origen');
  check('el diagnóstico dice que el vídeo va por blob', /<video>: 1 \(blob/.test(mseDiagnostic), mseDiagnostic);
  if (shots) await msePopup.screenshot(join(shots, `popup-reload-${browser.name}.png`));
  await msePopup.close();
  await msePage.close();

  // ---------------------------------------------------------------------------
  section('Limpieza al cerrar pestañas');
  const leftovers = await poll(async () => {
    const keys = await control.evaluate(`${API}.storage.session.get(null).then((all) => Object.keys(all))`);
    const gone = [index.tabId, embed.tabId, drm.tabId, mse.tabId].every((id) => !keys.includes(`tab:${id}`));
    return gone ? { keys } : null;
  }, 'que se borre el estado de las pestañas cerradas').catch((err) => ({ error: err.message }));
  check('no queda estado de pestañas cerradas', !leftovers.error, leftovers);

  return summary();
}

const { server, url: site } = await startServer(0);
const results = {};
for (const name of targets) {
  console.log(`\n══════ ${name} ══════`);
  let browser;
  try {
    browser = await LAUNCHERS[name]();
    results[name] = await run(browser, site);
  } catch (err) {
    results[name] = false;
    console.error(`\nFALLO en ${name}: ${err.message}`);
  } finally {
    await browser?.close().catch(() => {});
  }
}
server.close();

console.log(`\nResultado: ${targets.map((name) => `${name} ${results[name] ? 'bien' : 'MAL'}`).join(' · ')}`);
process.exit(targets.every((name) => results[name]) ? 0 : 1);
