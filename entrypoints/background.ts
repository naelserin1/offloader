import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { candidateId, classify, extensionOf, sizeFromHeaders } from '@/lib/detect/classify';
import { deepScan } from '@/lib/detect/deepscan';
import { classifyDoc, docSpecs, docTitle, filenameFromDisposition } from '@/lib/detect/docs';
import { matchEmbed } from '@/lib/detect/embeds';
import { firstVariantUrl, mergeChildInfo, parseDash, parseHls } from '@/lib/detect/manifest';
import {
  addCandidate,
  addDrmSignals,
  addSeen,
  applyInspectError,
  applyManifest,
  candidateDrm,
  docCandidate,
  pendingInspection,
  resetTab,
  samePage,
  setFrame,
  visibleCandidates,
  visibleDocs,
  withPageCandidate,
} from '@/lib/detect/state';
import { forgetAllTabs, forgetTab, readTab, updateTab } from '@/lib/detect/store';
import { readSettings, watchSettings, writeSettings } from '@/lib/settings';
import { collectCookies } from '@/lib/cookies';
import { activeJobs, addJob, applyEvent, clearFinished, failActive, isActive } from '@/lib/download/jobs';
import { readJobs, updateJobs } from '@/lib/download/jobs-store';
import { NativeLink } from '@/lib/download/native';
import { pickQuick } from '@/lib/download/router';
import { cleanName, proposeName } from '@/lib/filename';
import { OUTDATED_HINT, documentOptions, hostOptions, supports } from '@/lib/download/options';
import { defaultSession } from '@/lib/download/session';
import { cryptoHint, helperMissingHint, osFromPlatform } from '@/lib/hints';
import { inspectPolicy } from '@/lib/security/origin';
import { toastForJob, toastForPick } from '@/lib/ui/toast-state';
import type {
  BackgroundMessage,
  Candidate,
  ContentMessage,
  DocFormat,
  DocLink,
  DownloadJob,
  DownloadMode,
  DrmSystem,
  FolderState,
  FrameReport,
  Os,
  PopupRequest,
  PopupResponse,
  RequestHeaders,
  SeenRequest,
  TabState,
  ToastState,
} from '@/lib/types';

// Solo cableado: la lógica vive en lib/. El service worker se reinicia a menudo,
// así que el estado va en storage.session (lib/detect/store.ts). Los Map/Set de
// aquí son cachés de vida corta: perderlos solo cuesta repetir un trabajo.

const WATCHED_TYPES = ['media', 'xmlhttprequest', 'other', 'object', 'main_frame', 'sub_frame'] as const;
const FILTER = { urls: ['<all_urls>'], types: [...WATCHED_TYPES] };

// Chromium esconde Referer y Origin salvo que se pida `extraHeaders`; Firefox
// los da siempre y rechaza esa opción.
const SENT_HEADERS_SPEC = (
  import.meta.env.FIREFOX ? ['requestHeaders'] : ['requestHeaders', 'extraHeaders']
) as ['requestHeaders', 'extraHeaders'];

/** Origen de quien hizo la petición: `initiator` en Chromium, `originUrl` en Firefox. */
function requesterOrigin(details: { initiator?: string; originUrl?: string }): string | undefined {
  if (details.initiator) return details.initiator;
  try {
    return details.originUrl ? new URL(details.originUrl).origin : undefined;
  } catch {
    return undefined;
  }
}

const MAX_SENT_HEADERS = 400;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const INSPECT_TIMEOUT_MS = 8000;
const MAX_URLS_PER_SCAN = 20;
/** Documentos que un frame puede declarar de una vez, y de una pestaña que se bajan de golpe. */
const MAX_DOCS_PER_SCAN = 60;
const MAX_DOCS_AT_ONCE = 40;
const MAX_URL_LENGTH = 2048;
/** El diálogo de carpetas lo cierra el ayudante a los diez minutos; se espera un poco más. */
const PICK_TIMEOUT_MS = 11 * 60 * 1000;
const SET_FOLDER_TIMEOUT_MS = 20 * 1000;
const MAX_TALLY_GROUPS = 200;
const TALLY_FLUSH_MS = 1500;
/** Color del contador del icono: el de la marca (ver popup/style.css). */
const BADGE_COLOR = '#0f766e';
/** Tipos de mensaje que solo puede mandar una página de la extensión. */
const POPUP_REQUESTS: ReadonlySet<string> = new Set<PopupRequest['type']>([
  'helper-status',
  'download',
  'download-page',
  'download-docs',
  'cancel',
  'reveal',
  'clear-finished',
  'pick-folder',
  'set-folder',
  'open-folder',
]);
const DRM_SYSTEMS: readonly DrmSystem[] = ['widevine', 'playready', 'fairplay', 'clearkey', 'unknown'];

export default defineBackground(() => {
  /** requestId → cabeceras enviadas, hasta que llega la respuesta. */
  const sentHeaders = new Map<string, RequestHeaders>();
  /** Manifiestos que se están leyendo ahora mismo. */
  const inspecting = new Set<string>();

  // Lo que se guarda de cada pestaña solo lo leen las páginas de la extensión,
  // nunca un content script. Es el valor por defecto; aquí queda explícito.
  void browser.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

  // --- Encendido y apagado ----------------------------------------------------
  //
  // La verdad está en storage.local; `enabled` es su copia en memoria. Hasta que
  // se lee (`powerReady`) nada se guarda: todo lo que modifica estado espera.
  let enabled = true;

  async function refreshBadge(tabId: number, state: TabState): Promise<void> {
    const count = enabled ? visibleCandidates(state).length + visibleDocs(state).length : 0;
    try {
      await browser.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
      await browser.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' });
    } catch {
      // La pestaña ya no existe.
    }
  }

  /** Aplica un cambio, refresca el contador y lee los manifiestos nuevos. */
  async function record(tabId: number, change: (state: TabState) => TabState): Promise<void> {
    try {
      await powerReady;
      if (!enabled) return;
      let state = await updateTab(tabId, change);
      if (!state.pageUrl) {
        const tab = await browser.tabs.get(tabId).catch(() => null);
        const url = tab?.url;
        if (url) state = await updateTab(tabId, (s) => (s.pageUrl ? s : { ...s, pageUrl: url }));
      }
      state = await updateTab(tabId, (s) => withPageCandidate(s, Date.now()));
      await refreshBadge(tabId, state);
      for (const candidate of pendingInspection(state)) void inspect(tabId, candidate, state.pageUrl);
    } catch (err) {
      console.warn('[offloader] no se pudo guardar el estado de la pestaña', tabId, err);
    }
  }

  async function readCapped(response: Response, maxBytes: number): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    return new Blob(chunks as BlobPart[]).text();
  }

  /**
   * Petición de solo lectura que la extensión hace por su cuenta. La URL la
   * eligió la página, así que va acotada (ver lib/security/origin.ts):
   *  - con la sesión del usuario solo si es del mismo sitio que la página;
   *  - nunca a la red local desde una página que no lo es;
   *  - sin seguir redirecciones, que podrían llevarla a cualquiera de las dos.
   * Devuelve `null` si la política no deja pedirla.
   */
  function guardedFetch(url: string, pageUrl: string): Promise<Response> | null {
    const policy = inspectPolicy(url, pageUrl);
    if (policy === 'never') return null;
    return fetch(url, {
      credentials: policy === 'with-session' ? 'include' : 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(INSPECT_TIMEOUT_MS),
    });
  }

  /**
   * Relee un manifiesto que la página ya cargó, para saber calidades y si lleva
   * DRM. Es lo único que la extensión pide por su cuenta, y solo para manifiestos
   * vistos en la red: uno que la página solo declara en el DOM no se toca.
   */
  async function inspect(tabId: number, candidate: Candidate, pageUrl: string): Promise<void> {
    const key = `${tabId}|${candidate.id}`;
    if (inspecting.has(key)) return;
    inspecting.add(key);
    try {
      const request = guardedFetch(candidate.url, pageUrl);
      if (!request) {
        await record(tabId, (s) => applyInspectError(s, candidate.id, 'está en la red local'));
        return;
      }
      const response = await request;
      if (!response.ok) {
        await record(tabId, (s) => applyInspectError(s, candidate.id, `HTTP ${response.status}`));
        return;
      }
      const text = await readCapped(response, MAX_MANIFEST_BYTES);
      const base = response.url || candidate.url;
      let info = candidate.kind === 'hls' ? parseHls(text, base) : parseDash(text);

      // En HLS el cifrado y las claves de DRM van en la lista de segmentos, no en
      // la maestra: se mira también la primera variante, que la página ya cargó.
      const variant = info?.playlistType === 'master' ? firstVariantUrl(text, base) : null;
      if (info && variant) {
        try {
          const child = await guardedFetch(variant, pageUrl);
          const childInfo = child?.ok
            ? parseHls(await readCapped(child, MAX_MANIFEST_BYTES), child.url || variant)
            : null;
          if (childInfo) info = mergeChildInfo(info, childInfo);
        } catch {
          // Sin la variante se queda con lo que dice la maestra.
        }
      }
      const result = info;
      await record(tabId, (s) => applyManifest(s, candidate.id, result));
    } catch (err) {
      const reason = err instanceof DOMException && err.name === 'TimeoutError' ? 'sin respuesta' : 'error de red';
      await record(tabId, (s) => applyInspectError(s, candidate.id, reason));
    } finally {
      inspecting.delete(key);
    }
  }

  // --- Recuento de peticiones, para el diagnóstico ---------------------------

  /** Peticiones contadas desde el último volcado, por pestaña. */
  const tallies = new Map<number, Map<string, SeenRequest>>();
  const flushTimers = new Map<number, ReturnType<typeof setTimeout>>();

  function dropTally(tabId: number): void {
    tallies.delete(tabId);
    clearTimeout(flushTimers.get(tabId));
    flushTimers.delete(tabId);
  }

  /** Apunta una petición (solo host, tipo y extensión) y programa el volcado al estado. */
  function tally(tabId: number, type: string, url: string, contentType: string | undefined): void {
    if (!enabled || type === 'main_frame' || type === 'sub_frame') return;
    let host: string;
    let ext: string;
    try {
      const parsed = new URL(url);
      host = parsed.host;
      ext = extensionOf(parsed.pathname);
    } catch {
      return;
    }
    const entry: SeenRequest = {
      host,
      type,
      contentType: (contentType ?? '').split(';')[0]!.trim().toLowerCase(),
      ext: /^[a-z0-9]{1,5}$/.test(ext) ? ext : '',
      count: 1,
    };
    const key = `${entry.host}|${entry.type}|${entry.contentType}|${entry.ext}`;
    let pending = tallies.get(tabId);
    if (!pending) tallies.set(tabId, (pending = new Map()));
    const before = pending.get(key);
    if (before) before.count++;
    else if (pending.size < MAX_TALLY_GROUPS) pending.set(key, entry);

    if (flushTimers.has(tabId)) return;
    flushTimers.set(
      tabId,
      setTimeout(() => {
        const fresh = [...(tallies.get(tabId)?.values() ?? [])];
        dropTally(tabId);
        void record(tabId, (s) => addSeen(s, fresh));
      }, TALLY_FLUSH_MS),
    );
  }

  // --- Detección por red (solo observación) ---------------------------------

  type SendDetails = Parameters<Parameters<typeof browser.webRequest.onSendHeaders.addListener>[0]>[0];
  type ResponseDetails = Parameters<Parameters<typeof browser.webRequest.onResponseStarted.addListener>[0]>[0];

  function onSendHeaders(details: SendDetails): void {
    if (!enabled || details.tabId < 0) return;
    const headers: RequestHeaders = {};
    for (const header of details.requestHeaders ?? []) {
      const name = header.name.toLowerCase();
      // Solo estas dos. La cabecera Cookie no se guarda nunca.
      if (name === 'referer') headers.referer = header.value;
      else if (name === 'origin') headers.origin = header.value;
    }
    if (!headers.referer && !headers.origin) return;
    if (sentHeaders.size >= MAX_SENT_HEADERS) {
      const oldest = sentHeaders.keys().next().value;
      if (oldest !== undefined) sentHeaders.delete(oldest);
    }
    sentHeaders.set(details.requestId, headers);
  }

  function onResponseStarted(details: ResponseDetails): void {
    const sent = sentHeaders.get(details.requestId);
    sentHeaders.delete(details.requestId);
    if (!enabled || details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return;

    const header = (name: string) =>
      details.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
    const contentType = header('content-type');
    tally(details.tabId, details.type, details.url, contentType);
    const size = sizeFromHeaders(header('content-length'), header('content-range'));
    const kind = classify({ url: details.url, contentType, size });
    const requester = requesterOrigin(details);
    if (!kind) {
      // No es vídeo: puede ser una presentación o un documento (abierto en la pestaña,
      // en un visor incrustado, o descargado al pulsar un enlace).
      const disposition = header('content-disposition');
      const format = classifyDoc({ url: details.url, contentType, disposition });
      if (!format) return;
      const doc = docCandidate(
        { url: details.url, format, label: filenameFromDisposition(disposition) },
        details.frameId,
        'network',
        Date.now(),
        { contentType, size, headers: sent ?? (requester ? { origin: requester } : undefined) },
      );
      void record(details.tabId, (s) => addCandidate(s, doc));
      return;
    }

    const candidate: Candidate = {
      id: candidateId(kind, details.url),
      kind,
      url: details.url,
      frameId: details.frameId,
      source: 'network',
      contentType,
      size: kind === 'direct' ? size : undefined,
      headers: sent ?? (requester ? { origin: requester } : undefined),
      detectedAt: Date.now(),
    };
    void record(details.tabId, (s) => addCandidate(s, candidate));
  }

  /** Empieza a observar la red. Se llama al arrancar (en síncrono) y al encender. */
  function attach(): void {
    if (!browser.webRequest.onSendHeaders.hasListener(onSendHeaders)) {
      browser.webRequest.onSendHeaders.addListener(onSendHeaders, FILTER, SENT_HEADERS_SPEC);
    }
    if (!browser.webRequest.onResponseStarted.hasListener(onResponseStarted)) {
      browser.webRequest.onResponseStarted.addListener(onResponseStarted, FILTER, ['responseHeaders']);
    }
  }

  /** Deja de observar la red: apagado, las peticiones ni siquiera despiertan al background. */
  function detach(): void {
    browser.webRequest.onSendHeaders.removeListener(onSendHeaders);
    browser.webRequest.onResponseStarted.removeListener(onResponseStarted);
  }

  // Los listeners tienen que registrarse en el primer tick para que el navegador
  // despierte al background con ellos; si resulta estar apagado, se quitan enseguida.
  attach();

  async function showPower(on: boolean): Promise<void> {
    const folder = on ? 'icon' : 'icon-off';
    await browser.action
      .setIcon({ path: { 16: `/${folder}/16.png`, 32: `/${folder}/32.png`, 48: `/${folder}/48.png` } })
      .catch(() => {});
    await browser.action.setTitle({ title: on ? 'Offloader' : 'Offloader — apagado' }).catch(() => {});
  }

  /** Aplica el interruptor. Apagar borra todo lo que se había visto en las pestañas. */
  async function applyPower(on: boolean): Promise<void> {
    enabled = on;
    await showPower(on);
    if (on) {
      attach();
      return;
    }
    detach();
    sentHeaders.clear();
    for (const tabId of [...tallies.keys()]) dropTally(tabId);
    const cleared = await forgetAllTabs().catch(() => [] as number[]);
    await Promise.all(cleared.map((tabId) => browser.action.setBadgeText({ tabId, text: '' }).catch(() => {})));
  }

  const powerReady: Promise<void> = readSettings()
    .then((settings) => applyPower(settings.enabled))
    .catch((err) => console.warn('[offloader] no se pudieron leer los ajustes', err));

  watchSettings((settings) => {
    if (settings.enabled !== enabled) void applyPower(settings.enabled);
  });

  // Atajo de teclado para encender y apagar.
  browser.commands?.onCommand.addListener((command) => {
    if (command === 'toggle-power') void writeSettings({ enabled: !enabled });
  });

  // --- Ciclo de vida de la pestaña -------------------------------------------

  // Cambio de URL (navegación normal o de SPA): la lista empieza de cero.
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const url = changeInfo.url;
    if (!url || !enabled) return;
    void (async () => {
      let reset = false;
      try {
        const state = await updateTab(tabId, (s) => {
          if (samePage(s.pageUrl, url)) return s;
          reset = true;
          return resetTab(s, url, Date.now());
        });
        if (!reset) return;
        dropTally(tabId);
        await refreshBadge(tabId, state);
        // Los frames que siguen vivos (SPA) vuelven a declarar lo que tienen.
        const message: BackgroundMessage = { type: 'rescan' };
        await browser.tabs.sendMessage(tabId, message).catch(() => {});
      } catch (err) {
        console.warn('[offloader] no se pudo reiniciar la pestaña', tabId, err);
      }
    })();
  });

  const forget = (tabId: number): void => {
    dropTally(tabId);
    void forgetTab(tabId).catch(() => {});
  };
  browser.tabs.onRemoved.addListener(forget);
  browser.tabs.onReplaced?.addListener((_added, removed) => forget(removed));

  // --- Descargas a través del ayudante local ----------------------------------

  const hasActiveJobs = async (): Promise<boolean> => activeJobs(await readJobs()).length > 0;

  /** Enseña un aviso en el frame principal de la pestaña. Si ya no existe, no pasa nada. */
  function notify(tabId: number, toast: ToastState): void {
    const message: BackgroundMessage = { type: 'toast', toast };
    void browser.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => {});
  }

  const link = new NativeLink(
    (event) => {
      void updateJobs((jobs) => applyEvent(jobs, event, Date.now()))
        .then((jobs) => {
          const job = 'id' in event ? jobs.find((j) => j.id === event.id) : undefined;
          if (job?.viaGesture) notify(job.tabId, toastForJob(job));
          link.releaseWhenIdle(hasActiveJobs);
        })
        .catch((err) => console.warn('[offloader] no se pudo guardar el progreso', err));
    },
    (reason) => {
      void updateJobs((jobs) =>
        failActive(jobs, `El ayudante local se cerró antes de terminar (${reason}).`, Date.now()),
      ).catch(() => {});
    },
  );

  // Si el background arranca y hay descargas "en marcha", son de una vida
  // anterior: su puerto ya no existe y el ayudante las canceló.
  void readJobs()
    .then((jobs) => {
      if (activeJobs(jobs).length === 0) return;
      return updateJobs((current) => failActive(current, 'La descarga se interrumpió.', Date.now()));
    })
    .catch(() => {});

  const refuse = (error: string): PopupResponse => ({ ok: false, error });

  /** Sistema del navegador: de él depende cómo se instala lo que falte. */
  const platformOs: Promise<Os> = browser.runtime
    .getPlatformInfo()
    .then((info) => osFromPlatform(info.os))
    .catch((): Os => 'other');

  /** Lo que hace falta para lanzar una descarga, venga de un candidato o de la URL de la pestaña. */
  interface Launch {
    tabId: number;
    url: string;
    kind: DownloadJob['kind'];
    name: unknown;
    maxHeight: unknown;
    /** Vídeo entero o solo el audio. */
    mode: DownloadMode;
    /** Mandar al ayudante las cookies del usuario para esta descarga. */
    withSession: boolean;
    referer: string | undefined;
    origin: string | undefined;
    /** El vídeo va cifrado con AES-128: el ayudante tiene que poder descifrar. */
    encrypted: boolean;
    /** Lanzada con Alt + doble clic: su progreso se enseña en la página. */
    viaGesture?: boolean;
    candidateId?: string;
    /** Idioma del audio elegido para este vídeo. */
    audioLang?: unknown;
    /** No es un vídeo: es un documento de este tipo. */
    document?: DocFormat;
  }

  async function launch(job: Launch): Promise<PopupResponse> {
    const helper = await link.status();
    if (!helper.available) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(`Falta el ayudante local (${helper.error ?? 'no responde'}). ${helperMissingHint(await platformOs)}`);
    }
    if (job.encrypted && helper.crypto === false) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(cryptoHint(helper.platform ?? (await platformOs)));
    }
    // Formato de audio, contenedor, subtítulos e idioma salen de los ajustes; solo se
    // pide lo que este ayudante dice que sabe hacer.
    const resolved = job.document
      ? documentOptions(job.document, helper)
      : hostOptions(
          {
            mode: job.mode,
            ...(typeof job.maxHeight === 'number' ? { maxHeight: job.maxHeight } : {}),
            ...(typeof job.audioLang === 'string' ? { audioLang: job.audioLang } : {}),
          },
          await readSettings(),
          helper,
        );
    if (!resolved.ok) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(resolved.error);
    }

    const tab = await browser.tabs.get(job.tabId).catch(() => null);
    // La URL la puso la página: sus cookies solo van enteras si es del mismo sitio.
    const cookies = job.withSession
      ? await collectCookies(job.url, tab?.url, (tab as { cookieStoreId?: string } | null)?.cookieStoreId)
      : [];

    const name = cleanName(typeof job.name === 'string' ? job.name : '') || (job.document ? 'documento' : 'video');
    const entry: DownloadJob = {
      id: crypto.randomUUID(),
      tabId: job.tabId,
      name,
      kind: job.kind,
      status: 'starting',
      startedAt: Date.now(),
      ...(job.viaGesture ? { viaGesture: true } : {}),
      ...(job.candidateId ? { candidateId: job.candidateId } : {}),
      ...(job.mode === 'audio' && !job.document ? { mode: 'audio' as const } : {}),
      ...(job.document ? { format: job.document } : {}),
    };
    await updateJobs((jobs) => addJob(jobs, entry));
    if (entry.viaGesture) notify(entry.tabId, toastForJob(entry));
    link.post({
      type: 'download',
      id: entry.id,
      url: job.url,
      name,
      ...resolved.options,
      headers: { referer: job.referer, origin: job.origin, userAgent: navigator.userAgent },
      cookies,
    });
    return { ok: true, jobId: entry.id };
  }

  async function startDownload(request: Extract<PopupRequest, { type: 'download' }>): Promise<PopupResponse> {
    if (typeof request.tabId !== 'number' || typeof request.candidateId !== 'string') {
      return refuse('Petición de descarga incompleta.');
    }
    const state = await readTab(request.tabId);
    const candidate = state.candidates.find((c) => c.id === request.candidateId);
    if (!candidate) return refuse('Ese vídeo ya no está en la lista. Recarga la página y vuelve a intentarlo.');
    if (candidate.kind === 'doc') {
      return launchDoc(request.tabId, state, candidate, typeof request.name === 'string' ? request.name : '');
    }
    if (candidateDrm(candidate).length > 0) {
      return refuse('Ese vídeo está protegido con DRM y no se puede descargar.');
    }
    return launch({
      tabId: request.tabId,
      url: candidate.url,
      kind: candidate.kind,
      name: request.name,
      maxHeight: request.maxHeight,
      audioLang: request.audioLang,
      mode: request.mode === 'audio' ? 'audio' : 'video',
      withSession: typeof request.useSession === 'boolean' ? request.useSession : defaultSession(candidate),
      // La página no se manda a sí misma como procedencia; un iframe sí lleva la página que lo incrusta.
      referer: candidate.kind === 'page' ? undefined : (candidate.headers?.referer ?? (state.pageUrl || undefined)),
      origin: candidate.headers?.origin,
      encrypted: candidate.manifest?.encryption === 'aes-128',
    });
  }

  /**
   * Guarda una presentación o un documento. Se baja tal cual, con la sesión del
   * usuario acotada por sitio como en cualquier descarga. `fallback` es el nombre
   * de la página, para cuando el documento no dice cómo se llama.
   */
  function launchDoc(tabId: number, state: TabState, candidate: Candidate, fallback: string): Promise<PopupResponse> {
    if (!candidate.format) return Promise.resolve(refuse('No se sabe qué tipo de documento es.'));
    // Una dirección que la página solo declara no puede llevar al ayudante a la red local.
    if (candidate.source === 'dom' && inspectPolicy(candidate.url, state.pageUrl) === 'never') {
      return Promise.resolve(refuse('Ese documento está en tu red local y esta página no: no se descarga.'));
    }
    return launch({
      tabId,
      url: candidate.url,
      kind: 'doc',
      name: docTitle(candidate, cleanName(fallback)),
      maxHeight: undefined,
      mode: 'video',
      withSession: true,
      referer: candidate.headers?.referer ?? (state.pageUrl || undefined),
      origin: undefined,
      encrypted: false,
      candidateId: candidate.id,
      document: candidate.format,
    });
  }

  /** Varios documentos de una vez. El ayudante los pone en cola y baja tres a la vez. */
  async function startDocs(request: Extract<PopupRequest, { type: 'download-docs' }>): Promise<PopupResponse> {
    const ids = Array.isArray(request.candidateIds)
      ? request.candidateIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_DOCS_AT_ONCE)
      : [];
    if (typeof request.tabId !== 'number' || ids.length === 0) return refuse('Petición de descarga incompleta.');
    const state = await readTab(request.tabId);
    const wanted = new Set(ids);
    const docs = state.candidates.filter((c) => c.kind === 'doc' && wanted.has(c.id));
    if (docs.length === 0) return refuse('Esos documentos ya no están en la lista. Recarga la página y vuelve a intentarlo.');
    const helper = await link.status();
    if (helper.available && docs.length > 3 && !supports(helper, 'queue')) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(`Tu ayudante local solo baja tres cosas a la vez. ${OUTDATED_HINT}`);
    }
    const fallback = await nameForTab(request.tabId);
    let started = 0;
    let failure: string | undefined;
    for (const doc of docs) {
      const response = await launchDoc(request.tabId, state, doc, fallback);
      if (response.ok) started++;
      else failure ??= response.error;
    }
    if (started === 0) return refuse(failure ?? 'No se pudo descargar ningún documento.');
    return { ok: true, started };
  }

  // --- Carpeta de destino -------------------------------------------------------

  /** Cambia la carpeta de destino: con el diálogo del sistema (sin `path`) o a una ruta dada. */
  async function changeFolder(path: string | undefined): Promise<PopupResponse> {
    const helper = await link.status();
    if (!helper.available) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(`Falta el ayudante local (${helper.error ?? 'no responde'}). ${helperMissingHint(await platformOs)}`);
    }
    if (!supports(helper, 'folder')) {
      link.releaseWhenIdle(hasActiveJobs);
      return refuse(`No se puede cambiar la carpeta desde aquí. ${OUTDATED_HINT}`);
    }
    const reply = await link.askFolder(path, path === undefined ? PICK_TIMEOUT_MS : SET_FOLDER_TIMEOUT_MS);
    link.releaseWhenIdle(hasActiveJobs);
    if (reply.type === 'lost') return refuse(`El ayudante local no contestó (${reply.reason}).`);
    if (!reply.ok && !reply.cancelled) return refuse(reply.error ?? 'No se pudo cambiar la carpeta.');
    const folder: FolderState = {
      outDir: reply.outDir,
      recentDirs: Array.isArray(reply.recentDirs) ? reply.recentDirs.filter((d) => typeof d === 'string') : [],
      freeBytes: typeof reply.freeBytes === 'number' ? reply.freeBytes : null,
    };
    return { ok: true, folder, ...(reply.cancelled ? { cancelled: true } : {}) };
  }

  /**
   * "Probar con esta página": se le pasa a yt-dlp la dirección de la pestaña.
   * La URL sale del navegador, nunca de lo que diga el popup.
   */
  async function startPageDownload(request: Extract<PopupRequest, { type: 'download-page' }>): Promise<PopupResponse> {
    if (typeof request.tabId !== 'number') return refuse('Petición de descarga incompleta.');
    if (!enabled) return refuse('Offloader está apagado.');
    const tab = await browser.tabs.get(request.tabId).catch(() => null);
    const url = tab?.url;
    if (!url || !/^https?:\/\//i.test(url)) return refuse('Esta página no tiene una dirección que se pueda descargar.');
    // Aquí no hay teclas de calidad: valen las de las opciones.
    const settings = await readSettings();
    return launch({
      tabId: request.tabId,
      url,
      kind: 'page',
      name: request.name,
      maxHeight: request.maxHeight ?? settings.maxHeight ?? undefined,
      mode: request.mode === 'audio' || request.mode === 'video' ? request.mode : settings.mode,
      withSession: request.useSession === true,
      referer: undefined,
      origin: undefined,
      encrypted: false,
    });
  }

  /** Nombre para una descarga del gesto: el título de la página, leído del frame principal. */
  async function nameForTab(tabId: number): Promise<string> {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    try {
      const [top] = await browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: deepScan });
      return proposeName((top?.result as FrameReport | undefined)?.title, tab?.url ?? '');
    } catch {
      return proposeName({ h1: '', og: '', doc: tab?.title ?? '' }, tab?.url ?? '');
    }
  }

  /**
   * Alt + doble clic sobre un vídeo. El content script solo dice en qué frame
   * fue: qué se baja sale de los candidatos ya vistos en esa pestaña.
   */
  async function handleGesture(tabId: number, frameId: number, frameUrl: string | undefined, raw: Record<string, unknown>): Promise<void> {
    // El gesto se puede desactivar en las opciones. El content script ya no lo
    // manda, pero quien decide es el background.
    const settings = await readSettings();
    if (!settings.gesture) return;
    const state = await readTab(tabId);
    const pick = pickQuick(state, {
      frameId,
      frameUrl,
      ...(typeof raw.src === 'string' && /^https?:\/\//i.test(raw.src) ? { src: raw.src } : {}),
      eme: raw.eme === true,
    });
    const toastId = `gesture:${tabId}`;
    if (pick.kind !== 'one') {
      const toast = toastForPick(pick, toastId);
      if (toast) notify(tabId, toast);
      return;
    }

    const candidate = pick.candidate;
    const running = (await readJobs()).find((j) => isActive(j) && j.tabId === tabId && j.candidateId === candidate.id);
    if (running) {
      notify(tabId, { ...toastForJob(running), text: 'Ya se está descargando.' });
      return;
    }

    const response = await launch({
      tabId,
      url: candidate.url,
      kind: candidate.kind,
      name: await nameForTab(tabId),
      // Sin popup no hay nada que elegir: calidad y modo son los de las opciones.
      maxHeight: settings.maxHeight ?? undefined,
      mode: settings.mode,
      withSession: defaultSession(candidate),
      referer: candidate.kind === 'page' ? undefined : (candidate.headers?.referer ?? (state.pageUrl || undefined)),
      origin: candidate.headers?.origin,
      encrypted: candidate.manifest?.encryption === 'aes-128',
      viaGesture: true,
      candidateId: candidate.id,
    });
    if (!response.ok) notify(tabId, { id: toastId, state: 'error', title: 'Offloader', text: response.error });
  }

  async function handlePopup(request: PopupRequest): Promise<PopupResponse> {
    switch (request.type) {
      case 'helper-status': {
        const helper = await link.status();
        link.releaseWhenIdle(hasActiveJobs);
        return { ok: true, helper };
      }
      case 'download':
        return startDownload(request);
      case 'download-page':
        return startPageDownload(request);
      case 'download-docs':
        return startDocs(request);
      case 'pick-folder':
        return changeFolder(undefined);
      case 'set-folder':
        if (typeof request.path !== 'string' || request.path.trim() === '') return refuse('Escribe la ruta de la carpeta.');
        return changeFolder(request.path.trim().slice(0, 1024));
      case 'open-folder': {
        // El ayudante solo abre su carpeta de destino o una de las anteriores; cualquier otra ruta la ignora.
        const helper = await link.status();
        const path = typeof request.path === 'string' && request.path ? request.path : helper.outDir;
        if (!helper.available || !path) {
          link.releaseWhenIdle(hasActiveJobs);
          return refuse('El ayudante local no responde.');
        }
        link.post({ type: 'reveal', path });
        link.releaseWhenIdle(hasActiveJobs);
        return { ok: true };
      }
      case 'cancel': {
        const job = (await readJobs()).find((j) => j.id === request.jobId);
        if (job && isActive(job)) link.post({ type: 'cancel', id: job.id });
        return { ok: true };
      }
      case 'reveal': {
        const job = (await readJobs()).find((j) => j.id === request.jobId);
        if (!job?.path) return refuse('Esa descarga no tiene un archivo que mostrar.');
        link.post({ type: 'reveal', path: job.path });
        link.releaseWhenIdle(hasActiveJobs);
        return { ok: true };
      }
      case 'clear-finished':
        await updateJobs(clearFinished);
        return { ok: true };
    }
  }

  // --- Lo que cuentan los content scripts -------------------------------------

  const httpUrls = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)).slice(0, MAX_URLS_PER_SCAN)
      : [];
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  /** Los documentos que declara un frame: solo direcciones http(s) y, si viene, un texto corto. */
  const docLinks = (value: unknown): DocLink[] => {
    if (!Array.isArray(value)) return [];
    const links: DocLink[] = [];
    for (const item of value.slice(0, MAX_DOCS_PER_SCAN)) {
      const url = (item as { url?: unknown } | null)?.url;
      const label = (item as { label?: unknown } | null)?.label;
      if (typeof url !== 'string' || url.length > MAX_URL_LENGTH || !/^https?:\/\//i.test(url)) continue;
      links.push({ url, ...(typeof label === 'string' && label ? { label: label.slice(0, 200) } : {}) });
    }
    return links;
  };

  browser.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    // Solo mensajes de la propia extensión (sus páginas y sus content scripts).
    if (sender.id !== browser.runtime.id || typeof raw !== 'object' || raw === null) return;

    const type = (raw as { type?: unknown }).type;
    if (typeof type === 'string' && POPUP_REQUESTS.has(type)) {
      // Solo las páginas de la propia extensión pueden pedir descargas: un
      // content script comparte ID con ella, pero su URL es la de la página.
      if (!sender.url?.startsWith(browser.runtime.getURL(''))) return;
      handlePopup(raw as PopupRequest).then(sendResponse, (err: unknown) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) } satisfies PopupResponse),
      );
      return true; // la respuesta llega más tarde
    }

    const tabId = sender.tab?.id;
    // Apagado no se apunta nada, aunque un content script antiguo siga hablando.
    if (!enabled || tabId === undefined || tabId < 0) return;
    const message = raw as Partial<ContentMessage> & Record<string, unknown>;
    const frameId = sender.frameId ?? 0;

    if (message.type === 'scan') {
      const scan = (message.scan ?? {}) as Record<string, unknown>;
      const headers: RequestHeaders | undefined = sender.url ? { referer: sender.url } : undefined;
      const now = Date.now();
      const dom: Candidate[] = [];
      for (const url of httpUrls(message.embeds)) {
        const provider = matchEmbed(url);
        if (!provider) continue;
        dom.push({
          id: candidateId('embed', url),
          kind: 'embed',
          url,
          frameId,
          source: 'dom',
          provider: provider.id,
          headers,
          detectedAt: now,
        });
      }
      for (const url of httpUrls(message.videos)) {
        const kind = classify({ url }) ?? 'direct';
        dom.push({ id: candidateId(kind, url), kind, url, frameId, source: 'dom', headers, detectedAt: now });
      }
      // De cada enlace solo se usa la dirección: qué documento es lo decide `docSpecs`, no la página.
      for (const link of docLinks(message.docs)) {
        for (const spec of docSpecs(link)) dom.push(docCandidate(spec, frameId, 'dom', now, { headers }));
      }
      void record(tabId, (s) =>
        setFrame(
          s,
          frameId,
          { videoCount: count(scan.videoCount), mseCount: count(scan.mseCount), emeCount: count(scan.emeCount) },
          dom,
        ),
      );
    } else if (message.type === 'gesture') {
      void handleGesture(tabId, frameId, sender.url, message).catch((err) =>
        console.warn('[offloader] no se pudo atender el gesto', err),
      );
    } else if (message.type === 'gesture-cancel') {
      // Solo cancela descargas de esa misma pestaña lanzadas con el gesto.
      const jobId = message.jobId;
      if (typeof jobId === 'string') {
        void readJobs().then((jobs) => {
          const job = jobs.find((j) => j.id === jobId);
          if (job && isActive(job) && job.viaGesture && job.tabId === tabId) link.post({ type: 'cancel', id: job.id });
        });
      }
    } else if (message.type === 'drm') {
      const systems = Array.isArray(message.systems)
        ? message.systems.filter((s): s is DrmSystem => DRM_SYSTEMS.includes(s as DrmSystem))
        : [];
      if (systems.length > 0) void record(tabId, (s) => addDrmSignals(s, systems));
    }
  });
});
