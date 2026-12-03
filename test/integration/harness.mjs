// Arranca Firefox o Chromium en modo headless con la extensión compilada y da
// la misma interfaz para los dos: abrir una pestaña y evaluar código en ella.
// Sin dependencias: Chromium se maneja por CDP y Firefox por Marionette.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const CHROMIUM_ID = 'okcdcncjnldkeeendajakbbhladbbghg';
const FIREFOX_ID = 'offloader@offloader.local';
/** Firefox da a cada extensión un UUID interno al azar; la prueba lo fija por preferencia. */
const FIREFOX_UUID = '0ff10ade-0000-4000-8000-000000000001';

const outputDir = (name) => resolve(fileURLToPath(new URL(`../../.output/${name}`, import.meta.url)));
const CHROMIUM = process.env.CHROMIUM_BIN ?? '/usr/bin/chromium';
const FIREFOX = process.env.FIREFOX_BIN ?? '/usr/bin/firefox';

/** Repite `fn` hasta que devuelva algo con valor de verdad. */
export async function poll(fn, what, { timeout = 20000, interval = 150 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      const detail = last instanceof Error ? last.message : JSON.stringify(last);
      throw new Error(`Tiempo agotado esperando: ${what}. Último valor: ${detail}`);
    }
    await sleep(interval);
  }
}

function requireBuild(dir) {
  if (!existsSync(join(dir, 'manifest.json'))) {
    throw new Error(`No hay build en ${dir}. Ejecuta antes "npm run build".`);
  }
}

/**
 * Perfil desechable. OFFLOADER_TEST_TMP cambia dónde se crea; no uses TMPDIR
 * para eso: Chromium pone ahí un socket y falla si la ruta es larga.
 */
function tempProfile() {
  return mkdtempSync(join(process.env.OFFLOADER_TEST_TMP ?? tmpdir(), 'offloader-test-'));
}

async function stop(child, profile) {
  child.kill('SIGTERM');
  await new Promise((done) => {
    child.once('exit', done);
    setTimeout(done, 4000);
  });
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Envuelve una expresión para que su resultado vuelva como JSON, sea o no una promesa. */
const asJson = (expression) => `(async () => JSON.stringify(await (${expression})))()`;
const fromJson = (text) => (typeof text === 'string' ? JSON.parse(text) : undefined);

// ----------------------------------------------------------------------------
// Chromium (Chrome DevTools Protocol)

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 0;
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.fail(new Error(message.error.message));
    else waiter.ok(message.result);
  };
  const ready = new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error(`No se pudo conectar a ${wsUrl}`));
  });
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      pending.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { ready, send, close: () => ws.close() };
}

/**
 * `prepare({ profile })` se llama antes de arrancar el navegador (p. ej. para
 * registrar el ayudante nativo) y puede devolver variables de entorno extra.
 */
export async function launchChromium({ prepare } = {}) {
  const extension = outputDir('chrome-mv3');
  requireBuild(extension);
  const profile = tempProfile();
  const extraEnv = (await prepare?.({ profile, browser: 'chromium' })) ?? {};
  const child = spawn(
    CHROMIUM,
    [
      '--headless=new',
      `--user-data-dir=${profile}`,
      `--load-extension=${extension}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1000,800',
      // player.vimeo.com se resuelve a esta máquina: la prueba no sale a Internet.
      '--host-resolver-rules=MAP player.vimeo.com 127.0.0.1',
      'about:blank',
    ],
    { stdio: 'ignore', env: { ...process.env, ...extraEnv } },
  );

  const portFile = join(profile, 'DevToolsActivePort');
  const port = await poll(
    () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]),
    'el puerto de depuración de Chromium',
  );
  const base = `http://127.0.0.1:${port}`;
  await poll(async () => {
    const targets = await fetch(`${base}/json/list`).then((r) => r.json());
    return targets.some((t) => t.type === 'service_worker' && t.url.includes(CHROMIUM_ID));
  }, 'el service worker de Offloader');

  async function open(url) {
    const target = await fetch(`${base}/json/new?${url}`, { method: 'PUT' }).then((r) => r.json());
    const cdp = connectCdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    if (SCHEME) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: SCHEME }] });
    }
    // La pestaña nace en about:blank: hasta que carga la página pedida no hay
    // ni documento ni, en las de la extensión, `chrome.runtime`.
    await poll(async () => {
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: 'location.href !== "about:blank" && document.readyState === "complete"',
        returnByValue: true,
      });
      return result.value === true;
    }, `que cargue ${url}`);
    return {
      async evaluate(expression) {
        const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
          expression: asJson(expression),
          awaitPromise: true,
          returnByValue: true,
        });
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        }
        return fromJson(result.value);
      },
      async screenshot(path) {
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(path, Buffer.from(data, 'base64'));
      },
      /** Doble clic de verdad (evento de confianza) en un punto de la ventana. */
      async doubleClick(x, y, { alt = false } = {}) {
        const modifiers = alt ? 1 : 0;
        const mouse = (type, clickCount) =>
          cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount, modifiers });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
        await mouse('mousePressed', 1);
        await mouse('mouseReleased', 1);
        await mouse('mousePressed', 2);
        await mouse('mouseReleased', 2);
      },
      async close() {
        cdp.close();
        await fetch(`${base}/json/close/${target.id}`).catch(() => {});
      },
    };
  }

  return {
    name: 'chromium',
    extensionUrl: (path) => `chrome-extension://${CHROMIUM_ID}/${path}`,
    open,
    close: () => stop(child, profile),
  };
}

// ----------------------------------------------------------------------------
// Firefox (Marionette: mensajes "<longitud>:<json>" por TCP)

/** OFFLOADER_TEST_SCHEME=dark|light fija el tema con el que se pinta el popup (capturas). */
const SCHEME = ['dark', 'light'].includes(process.env.OFFLOADER_TEST_SCHEME) ? process.env.OFFLOADER_TEST_SCHEME : null;

const FIREFOX_PREFS = {
  'marionette.port': 0,
  // 0 = oscuro, 1 = claro, 2 = el del sistema.
  ...(SCHEME ? { 'layout.css.prefers-color-scheme.content-override': SCHEME === 'dark' ? 0 : 1 } : {}),
  'extensions.webextensions.uuids': JSON.stringify({ [FIREFOX_ID]: FIREFOX_UUID }),
  // player.vimeo.com se resuelve a esta máquina: la prueba no sale a Internet.
  'network.dns.localDomains': 'player.vimeo.com',
  // Un perfil nuevo llama a varios servicios de Mozilla al arrancar; aquí sobran.
  'app.normandy.enabled': false,
  'browser.aboutwelcome.enabled': false,
  'browser.safebrowsing.downloads.enabled': false,
  'browser.safebrowsing.malware.enabled': false,
  'browser.safebrowsing.phishing.enabled': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'datareporting.healthreport.uploadEnabled': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'extensions.update.enabled': false,
  'network.captive-portal-service.enabled': false,
  'network.connectivity-service.enabled': false,
  'services.settings.server': 'data:,#remote-settings-dummy/v1',
  'toolkit.telemetry.unified': false,
};

function connectMarionette(port) {
  const socket = connectTcp(port, '127.0.0.1');
  const pending = new Map();
  let buffer = Buffer.alloc(0);
  let nextId = 0;
  let greeted;
  const ready = new Promise((ok, fail) => {
    greeted = ok;
    socket.once('error', fail);
  });

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const colon = buffer.indexOf(0x3a);
      if (colon === -1) return;
      const length = Number(buffer.subarray(0, colon).toString());
      if (buffer.length < colon + 1 + length) return;
      const message = JSON.parse(buffer.subarray(colon + 1, colon + 1 + length).toString());
      buffer = buffer.subarray(colon + 1 + length);
      if (!Array.isArray(message)) {
        greeted(message);
        continue;
      }
      const [, id, error, result] = message;
      const waiter = pending.get(id);
      if (!waiter) continue;
      pending.delete(id);
      if (error) waiter.fail(new Error(`${error.error}: ${error.message}`));
      else waiter.ok(result);
    }
  });

  const send = (name, params = {}) =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      pending.set(id, { ok, fail });
      const json = JSON.stringify([0, id, name, params]);
      socket.write(`${Buffer.byteLength(json)}:${json}`);
    });
  return { ready, send, close: () => socket.destroy() };
}

export async function launchFirefox({ prepare } = {}) {
  const extension = outputDir('firefox-mv3');
  requireBuild(extension);
  const profile = tempProfile();
  const extraEnv = (await prepare?.({ profile, browser: 'firefox' })) ?? {};
  writeFileSync(
    join(profile, 'user.js'),
    Object.entries(FIREFOX_PREFS)
      .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
      .join('\n'),
  );
  const child = spawn(
    FIREFOX,
    ['--headless', '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', 'about:blank'],
    {
      stdio: 'ignore',
      // Hace falta para abrir páginas moz-extension:// desde la automatización.
      env: { ...process.env, ...extraEnv, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    },
  );

  const portFile = join(profile, 'MarionetteActivePort');
  const port = await poll(
    () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8')),
    'el puerto de Marionette de Firefox',
    { timeout: 40000 },
  );
  const marionette = connectMarionette(port);
  await marionette.ready;
  await marionette.send('WebDriver:NewSession', {});
  await marionette.send('Addon:Install', { path: extension, temporary: true });

  // Marionette tiene una sola "ventana actual": cada operación va en cola y
  // cambia primero a su pestaña.
  let queue = Promise.resolve();
  const exclusive = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };
  const send = marionette.send;

  function open(url) {
    return exclusive(async () => {
      let handle;
      // Si la última pestaña usada se cerró, Marionette se queda sin ventana actual.
      const before = await send('WebDriver:GetWindowHandles');
      await send('WebDriver:SwitchToWindow', { handle: before[0] });
      if (url.startsWith('moz-extension://')) {
        // Las páginas de la extensión solo se pueden abrir desde el contexto privilegiado.
        await send('Marionette:SetContext', { value: 'chrome' });
        try {
          await send('WebDriver:ExecuteScript', {
            script:
              'gBrowser.selectedTab = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });',
            args: [url],
          });
        } finally {
          await send('Marionette:SetContext', { value: 'content' });
        }
        handle = await poll(async () => {
          const handles = await send('WebDriver:GetWindowHandles');
          return handles.find((h) => !before.includes(h));
        }, 'la pestaña de la extensión');
        await send('WebDriver:SwitchToWindow', { handle });
        await poll(
          async () => (await send('WebDriver:ExecuteScript', { script: 'return document.readyState', args: [] })).value === 'complete',
          'que cargue la página de la extensión',
        );
      } else {
        ({ handle } = await send('WebDriver:NewWindow', { type: 'tab' }));
        await send('WebDriver:SwitchToWindow', { handle });
        await send('WebDriver:Navigate', { url });
      }

      return {
        evaluate: (expression) =>
          exclusive(async () => {
            await send('WebDriver:SwitchToWindow', { handle });
            const { value } = await send('WebDriver:ExecuteScript', {
              script: `return ${asJson(expression)}`,
              args: [],
            });
            return fromJson(value);
          }),
        screenshot: (path) =>
          exclusive(async () => {
            await send('WebDriver:SwitchToWindow', { handle });
            const { value } = await send('WebDriver:TakeScreenshot', { full: true });
            writeFileSync(path, Buffer.from(value, 'base64'));
          }),
        /** Doble clic de verdad (evento de confianza) en un punto de la ventana. */
        doubleClick: (x, y, { alt = false } = {}) =>
          exclusive(async () => {
            await send('WebDriver:SwitchToWindow', { handle, focus: true });
            const ALT = '\uE00A';
            const pause = { type: 'pause', duration: 0 };
            // Teclado y ratón avanzan a la vez, paso a paso: Alt baja antes del primer clic y sube tras el último.
            await send('WebDriver:PerformActions', {
              actions: [
                {
                  type: 'key',
                  id: 'teclado',
                  actions: [alt ? { type: 'keyDown', value: ALT } : pause, pause, pause, pause, pause, alt ? { type: 'keyUp', value: ALT } : pause],
                },
                {
                  type: 'pointer',
                  id: 'raton',
                  parameters: { pointerType: 'mouse' },
                  actions: [
                    { type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport', duration: 0 },
                    { type: 'pointerDown', button: 0 },
                    { type: 'pointerUp', button: 0 },
                    { type: 'pointerDown', button: 0 },
                    { type: 'pointerUp', button: 0 },
                    pause,
                  ],
                },
              ],
            });
            await send('WebDriver:ReleaseActions');
          }),
        close: () =>
          exclusive(async () => {
            await send('WebDriver:SwitchToWindow', { handle });
            await send('WebDriver:CloseWindow');
          }),
      };
    });
  }

  return {
    name: 'firefox',
    extensionUrl: (path) => `moz-extension://${FIREFOX_UUID}/${path}`,
    open,
    async close() {
      marionette.close();
      await stop(child, profile);
    },
  };
}

export const LAUNCHERS = { firefox: launchFirefox, chromium: launchChromium };

/** Lleva la cuenta de comprobaciones y las imprime. */
export function checker() {
  let failed = 0;
  let total = 0;
  return {
    check(name, ok, detail) {
      total++;
      if (ok) {
        console.log(`  ✓ ${name}`);
      } else {
        failed++;
        console.log(`  ✗ ${name}${detail === undefined ? '' : `\n      ${JSON.stringify(detail)}`}`);
      }
    },
    section(title) {
      console.log(`\n${title}`);
    },
    summary() {
      console.log(`\n${total - failed}/${total} comprobaciones correctas`);
      return failed === 0;
    },
  };
}
