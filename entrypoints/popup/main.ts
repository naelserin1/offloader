import './style.css';
import { browser } from 'wxt/browser';
import { deepScan } from '@/lib/detect/deepscan';
import { drmLabel } from '@/lib/detect/drm';
import { candidateDrm, emptyTab, tabDrm, visibleCandidates } from '@/lib/detect/state';
import { readTab, watchTab } from '@/lib/detect/store';
import { buildDiagnostic } from '@/lib/diagnostics';
import { isActive } from '@/lib/download/jobs';
import { readJobs, watchJobs } from '@/lib/download/jobs-store';
import { proposeName } from '@/lib/filename';
import { formatEta, formatSize, formatSpeed, hostOf, kindLabel, qualityOptions, shortName } from '@/lib/format';
import { pageProviderById } from '@/lib/detect/pages';
import { OUTDATED_HINT, defaultHeight, helperOutdated, supports } from '@/lib/download/options';
import { defaultSession } from '@/lib/download/session';
import {
  PROJECT_URL,
  cryptoHint,
  emptyHint,
  gestureKey,
  helperMissingHint,
  jsRuntimeHint,
  osFromPlatform,
} from '@/lib/hints';
import { securityPosture } from '@/lib/security/posture';
import { DEFAULT_SETTINGS, readSettings, watchSettings, writeSettings, type Settings } from '@/lib/settings';
import { processingText } from '@/lib/ui/toast-state';
import type {
  Candidate,
  DownloadJob,
  FrameReport,
  HelperStatus,
  Os,
  PageReport,
  PopupRequest,
  PopupResponse,
  TabState,
} from '@/lib/types';

const ALL_SITES = { origins: ['<all_urls>'] };

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

const version = browser.runtime.getManifest().version;
const app = $('#app');
const live = $('#live');
const offPanel = $('#off-panel');
const powerButton = $<HTMLButtonElement>('#power');
const statusText = $('#status');
const diagnostic = $<HTMLPreElement>('#diagnostic');
const copyButton = $<HTMLButtonElement>('#copy');
const helperBanner = $('#helper');
const nameRow = $('#name-row');
const nameInput = $<HTMLInputElement>('#name');
const jobsSection = $('#jobs');
const noJobs = $('#no-jobs');
const jobList = $<HTMLUListElement>('#job-list');
const clearButton = $<HTMLButtonElement>('#clear');
const shieldList = $<HTMLUListElement>('#shield-list');
const powerLabel = $('#power-label');
const countVideos = $('#count-videos');
const countDownloads = $('#count-downloads');
const countSecurity = $('#count-security');
const tryPage = $<HTMLButtonElement>('#try-page');
const tryPageError = $('#try-page-error');
const gestureTip = $('#gesture-tip');
const gestureKeyLabel = $('#gesture-key');
$('#version').textContent = `v${version}`;
$<HTMLButtonElement>('#open-options').addEventListener('click', () => void browser.runtime.openOptionsPage());

// --- Pestañas ------------------------------------------------------------------

type TabName = 'videos' | 'downloads' | 'security';
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>('.tab')];

function setTab(name: TabName): void {
  document.body.dataset.tab = name;
  for (const button of tabButtons) button.setAttribute('aria-selected', String(button.dataset.tab === name));
}

for (const button of tabButtons) {
  button.addEventListener('click', () => setTab(button.dataset.tab as TabName));
}

/** Contador de una pestaña: se esconde cuando no hay nada que contar. */
function setCount(node: HTMLElement, count: number): void {
  node.hidden = count === 0;
  node.textContent = String(count);
}

// Iconos de las filas, dibujados a mano: trazos estáticos, nada que venga de la página.
const ICON_PATHS: Record<Candidate['kind'], string[]> = {
  hls: ['M4 6h16v12H4z', 'M10.500 9.500v5l4-2.500z'],
  dash: ['M4 7h16', 'M4 12h16', 'M4 17h10'],
  direct: ['M7 3h7l4 4v14H7z', 'M14 3v4h4'],
  embed: ['M3 5h18v14H3z', 'M3 9h18'],
  page: ['M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z', 'M10 8.500v7l5.500-3.500z'],
};

function tile(kind: Candidate['kind']): HTMLElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICON_PATHS[kind]) {
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  const box = el('span', 'tile');
  box.append(svg);
  return box;
}

let tabId: number | undefined;
let tabUrl = '';
let state: TabState = emptyTab();
/** Inspección de la página; `undefined` mientras no ha terminado la primera. */
let page: PageReport | undefined;
/** Estado del ayudante local; `undefined` mientras no ha respondido. */
let helper: HelperStatus | undefined;
let enabled = true;
/** Opciones del usuario: de ahí sale qué tecla aparece marcada. */
let settings: Settings = DEFAULT_SETTINGS;
/** Sistema del navegador, para decir cómo se instala lo que falte. */
let os: Os = 'other';
let nameEdited = false;

/** Lo que se va a guardar de un vídeo: la mejor calidad, un tope de altura o solo el audio. */
type Choice = number | 'best' | 'audio';
/** Elección y último error por candidato: sobreviven a los repintados de la lista. */
const chosen = new Map<string, Choice>();
const rowErrors = new Map<string, string>();
const sessionChoice = new Map<string, boolean>();
const startingRows = new Set<string>();
let listSignature = '';

/** Todo el texto que viene de la página entra por `textContent`, nunca como HTML. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function ask(request: PopupRequest): Promise<PopupResponse> {
  try {
    const response = (await browser.runtime.sendMessage(request)) as PopupResponse | undefined;
    return response ?? { ok: false, error: 'La extensión no respondió.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const downloadable = (candidate: Candidate): boolean => candidateDrm(candidate).length === 0;

/** Una página o un reproductor: lo baja yt-dlp a partir de su dirección, sin manifiesto a la vista. */
const byAddress = (candidate: Candidate): boolean => candidate.kind === 'page' || candidate.kind === 'embed';

/** Topes de calidad cuando no se conocen las que hay: yt-dlp coge la mejor que no pase del tope. */
const STANDARD_HEIGHTS = [1080, 720, 480];

// --- Encendido y apagado -------------------------------------------------------

function renderPower(): void {
  document.body.dataset.power = enabled ? 'on' : 'off';
  powerButton.setAttribute('aria-checked', String(enabled));
  powerLabel.textContent = enabled ? 'Encendido' : 'Apagado';
  offPanel.hidden = enabled;
  live.hidden = !enabled;

  const count = enabled ? visibleCandidates(state).length : 0;
  setCount(countVideos, count);
  if (!enabled) {
    statusText.textContent = 'Apagado';
  } else {
    statusText.textContent =
      count === 0 ? 'Vigilando esta pestaña' : count === 1 ? '1 vídeo en esta pestaña' : `${count} vídeos en esta pestaña`;
  }
}

async function setPower(on: boolean): Promise<void> {
  enabled = on;
  if (!on) {
    // El background borra lo visto; aquí se refleja ya, sin esperar a que avise.
    state = emptyTab(tabUrl);
    page = undefined;
  }
  render();
  await writeSettings({ enabled: on });
  if (on) await inspectPage();
}

// --- Lista de vídeos ---------------------------------------------------------

/** Alturas entre las que se puede elegir para un candidato. Vacío si no se conocen. */
function heightsOf(candidate: Candidate): number[] {
  return byAddress(candidate) ? STANDARD_HEIGHTS : qualityOptions(candidate.manifest?.variants ?? []);
}

/** Lo que el usuario eligió para este vídeo o, si no ha tocado nada, lo que dicen las opciones. */
function choiceOf(candidate: Candidate): Choice {
  const picked = chosen.get(candidate.id);
  if (picked !== undefined) return picked;
  if (settings.mode === 'audio' && supports(helper, 'audio')) return 'audio';
  return defaultHeight(heightsOf(candidate), settings.maxHeight) ?? 'best';
}

async function startDownload(candidate: Candidate): Promise<void> {
  const choice = choiceOf(candidate);
  startingRows.add(candidate.id);
  rowErrors.delete(candidate.id);
  renderList(true);
  const response = await ask({
    type: 'download',
    tabId: tabId!,
    candidateId: candidate.id,
    name: nameInput.value,
    ...(choice === 'audio' ? { mode: 'audio' as const } : typeof choice === 'number' ? { maxHeight: choice } : {}),
    // Solo se manda cuando el usuario puede elegirlo; si no, decide el background.
    ...(candidate.kind === 'page' ? { useSession: sessionChoice.get(candidate.id) ?? defaultSession(candidate) } : {}),
  });
  startingRows.delete(candidate.id);
  if (!response.ok) rowErrors.set(candidate.id, response.error);
  renderList(true);
  // Aceptada: se enseña dónde se ve el progreso.
  if (response.ok) setTab('downloads');
}

/** Casilla "Con mi sesión": mandar o no las cookies del usuario en esta descarga. */
function sessionToggle(candidate: Candidate): HTMLElement {
  const label = el('label', 'session');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = sessionChoice.get(candidate.id) ?? defaultSession(candidate);
  box.addEventListener('change', () => sessionChoice.set(candidate.id, box.checked));
  label.append(box, document.createTextNode('Con mi sesión'));
  label.title = 'Márcalo si el vídeo es privado o exige haber iniciado sesión. Sin marcar, se descarga como un visitante cualquiera.';
  return label;
}

const downloadLabel = (choice: Choice): string => (choice === 'audio' ? 'Descargar audio' : 'Descargar');

/**
 * Teclas de lo que se guarda: "Mejor" y una por cada altura que ofrece el
 * manifiesto (o solo "Vídeo" si no se conocen), y "Audio" para quedarse con el sonido.
 */
function qualityPicker(candidate: Candidate, heights: number[], onPick: (choice: Choice) => void): HTMLElement {
  const group = el('div', 'qualities');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Qué se guarda');
  const options: Array<{ label: string; choice: Choice }> = [
    { label: heights.length > 0 ? 'Mejor' : 'Vídeo', choice: 'best' },
    ...heights.map((height) => ({ label: `${height}p`, choice: height })),
    { label: 'Audio', choice: 'audio' },
  ];
  const current = choiceOf(candidate);
  for (const option of options) {
    const key = el('button', 'quality', option.label);
    key.type = 'button';
    key.dataset.choice = String(option.choice);
    key.setAttribute('aria-pressed', String(current === option.choice));
    if (option.choice === 'audio') {
      key.classList.add('audio');
      key.title = 'Guarda solo el sonido, en el formato elegido en las opciones';
      // Un ayudante antiguo ignoraría la petición y bajaría el vídeo: mejor no ofrecerlo.
      if (helper?.available === true && !supports(helper, 'audio')) {
        key.disabled = true;
        key.title = OUTDATED_HINT;
      }
    }
    key.addEventListener('click', () => {
      chosen.set(candidate.id, option.choice);
      for (const sibling of group.children) sibling.setAttribute('aria-pressed', String(sibling === key));
      onPick(option.choice);
    });
    group.append(key);
  }
  return group;
}

function candidateRow(candidate: Candidate): HTMLElement {
  const row = el('li', 'candidate');
  row.dataset.kind = candidate.kind;
  row.dataset.id = candidate.id;

  row.append(tile(candidate.kind));

  const head = el('div', 'card-head');
  const name = el('span', 'name', byAddress(candidate) ? kindLabel(candidate) : shortName(candidate.url));
  name.title = candidate.url;
  head.append(name, el('span', 'badge', candidate.kind === 'page' ? 'Página' : candidate.kind === 'embed' ? 'Incrustado' : kindLabel(candidate)));
  row.append(head);

  const where = [candidate.kind === 'page' ? 'El vídeo de esta página' : hostOf(candidate.url)];
  if (candidate.frameId !== 0) where.push('en un iframe');
  if (candidate.size !== undefined) where.push(formatSize(candidate.size));
  if (candidate.manifest?.encryption === 'aes-128') where.push('cifrado AES-128');
  row.append(el('div', 'meta', where.filter(Boolean).join(' · ')));

  const drm = candidateDrm(candidate);
  if (drm.length > 0) {
    row.classList.add('protected');
    const known = drm.filter((s) => s !== 'unknown');
    row.append(el('div', 'note warn', `Protegido con DRM${known.length > 0 ? ` (${drmLabel(known)})` : ''}: no se puede descargar`));
  } else if (candidate.inspectError) {
    row.append(el('div', 'note', `No se pudo leer el manifiesto (${candidate.inspectError})`));
  }

  if (downloadable(candidate)) {
    // Calidades a la izquierda, acción a la derecha.
    const controls = el('div', 'controls');

    // Cifrado estándar, pero el ayudante no tiene con qué descifrarlo: se dice antes de intentarlo.
    const needsCrypto =
      candidate.manifest?.encryption === 'aes-128' && helper?.available === true && helper.crypto === false;
    const starting = startingRows.has(candidate.id);
    const button = el('button', 'primary download', starting ? 'Iniciando…' : downloadLabel(choiceOf(candidate)));
    button.type = 'button';
    button.disabled = starting || helper?.available !== true || needsCrypto;
    button.addEventListener('click', () => void startDownload(candidate));
    controls.append(
      qualityPicker(candidate, heightsOf(candidate), (choice) => {
        if (!startingRows.has(candidate.id)) button.textContent = downloadLabel(choice);
      }),
      button,
    );
    row.append(controls);
    if (needsCrypto) row.append(el('div', 'note warn crypto', cryptoHint(helper?.platform ?? os)));
    if (candidate.kind === 'page') row.append(sessionToggle(candidate));
    if (pageProviderById(candidate.provider)?.wantsJsRuntime && helper?.available && helper.jsRuntime === null) {
      row.append(el('div', 'note js-runtime', jsRuntimeHint(helper.platform ?? os)));
    }
  }

  const error = rowErrors.get(candidate.id);
  if (error) row.append(el('div', 'note warn error', error));
  return row;
}

/** Aviso cuando no hay nada que listar: dice qué pasa y qué hacer. */
function emptyState(): HTMLElement {
  const hint = emptyHint(state, page);
  const box = el('div', 'empty');
  box.dataset.hint = hint.kind;
  box.append(el('p', undefined, hint.text));
  if (hint.kind === 'permission') {
    const grant = el('button', undefined, 'Dar permiso');
    grant.type = 'button';
    grant.addEventListener('click', async () => {
      // Tiene que pedirse dentro del clic. Firefox puede cerrar el popup al mostrar su aviso.
      await browser.permissions.request(ALL_SITES).catch(() => false);
      await inspectPage();
    });
    box.append(grant);
  }
  return box;
}

/**
 * Pinta la lista. El estado de la pestaña cambia cada poco (recuento de
 * peticiones), así que solo se reconstruye el DOM si cambió algo que se ve:
 * reconstruirlo a cada rato deshace lo que el usuario está tocando.
 */
function renderList(force = false): void {
  const candidates = visibleCandidates(state);
  const drm = tabDrm(state);
  const signature = JSON.stringify([
    candidates.map((c) => [c.id, c.size, c.frameId, c.manifest, c.inspectError, c.provider]),
    drm,
    state.frames,
    enabled,
    helper?.available,
    helper?.crypto,
    helper?.jsRuntime,
    helper?.features,
    [settings.mode, settings.maxHeight, os],
    page ? [page.hasPermission, page.error, page.frames.map((f) => f.videos.length)] : null,
  ]);
  if (!force && signature === listSignature) return;
  listSignature = signature;

  const nodes: HTMLElement[] = [];
  if (drm.length > 0) {
    const known = drm.filter((s) => s !== 'unknown');
    nodes.push(
      el(
        'p',
        'banner warn',
        `Esta página usa DRM${known.length > 0 ? ` (${drmLabel(known)})` : ''}. Los vídeos protegidos no se pueden descargar.`,
      ),
    );
  }
  if (candidates.length === 0) {
    nodes.push(emptyState());
  } else {
    const list = el('ul', 'candidates');
    list.append(...candidates.map(candidateRow));
    nodes.push(list);
  }
  app.replaceChildren(...nodes);
  // Siempre que se pueda descargar algo, aunque sea probando con la dirección de la página.
  const canTryPage = helper?.available === true && /^https?:\/\//i.test(state.pageUrl || tabUrl) && !candidates.some((c) => c.kind === 'page');
  tryPage.hidden = !canTryPage;
  nameRow.hidden = !candidates.some(downloadable) && !canTryPage;
}

// --- Panel de seguridad ------------------------------------------------------

function renderShield(): void {
  const posture = securityPosture({ enabled, helper, pageUrl: state.pageUrl || tabUrl, os });
  // La pestaña avisa si hay algo que revisar; el detalle está dentro.
  countSecurity.hidden = !posture.some((s) => s.state === 'warn');
  shieldList.replaceChildren(
    ...posture.map((seal) => {
      const item = el('li');
      item.dataset.state = seal.state;
      item.dataset.seal = seal.id;
      item.append(el('strong', undefined, seal.label), document.createTextNode(seal.detail));
      return item;
    }),
  );
}

function render(): void {
  renderPower();
  renderList();
  renderHelper();
  renderShield();
  // El atajo solo se anuncia si está activado, y con la tecla de este sistema.
  gestureTip.hidden = !settings.gesture;
  gestureKeyLabel.textContent = gestureKey(os);
  diagnostic.textContent = buildDiagnostic(state, { version, userAgent: navigator.userAgent }, page);
}

// --- Ayudante local ----------------------------------------------------------

function renderHelper(): void {
  let problem: string | undefined;
  const missing = helper !== undefined && !helper.available;
  const outdated = helperOutdated(helper);
  if (missing) {
    problem = `Falta el ayudante local, que es quien hace las descargas. ${helperMissingHint(os)}`;
  } else if (helper?.available && !helper.ytDlp) {
    // Si el ayudante sabe por qué (instalado donde el aislamiento no llega), lo dice él.
    problem = helper.problem ?? 'El ayudante local no encuentra yt-dlp. Instálalo y vuelve a abrir Offloader.';
  } else if (helper?.available && !helper.ffmpeg) {
    problem = 'El ayudante local no encuentra ffmpeg. Sin él, muchos vídeos no se pueden unir en un solo archivo.';
  } else if (outdated) {
    problem = `Tu ayudante local es de una versión anterior (${helper?.version ?? 'desconocida'}). Sigue descargando vídeo, pero sin las opciones nuevas: solo audio, MKV y subtítulos. Para actualizarlo, descarga la última versión y vuelve a ejecutar el instalador.`;
  }
  helperBanner.hidden = !problem;
  helperBanner.textContent = problem ?? '';
  if (missing || (outdated && problem?.startsWith('Tu ayudante'))) {
    // Quien instala desde el catálogo no tiene la carpeta del proyecto: se le lleva a ella.
    const link = el('a', undefined, 'Abrir la página del proyecto');
    link.href = PROJECT_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    helperBanner.append(' ', link);
  }
  helperBanner.title = helper?.error ?? '';
  helperBanner.dataset.state = missing ? 'missing' : outdated ? 'outdated' : 'ok';
}

// --- Descargas ---------------------------------------------------------------

interface JobRow {
  row: HTMLLIElement;
  status: HTMLElement;
  bar: HTMLProgressElement;
  button: HTMLButtonElement;
}
/** Filas por descarga. Se actualizan en el sitio: el progreso llega varias veces por segundo. */
const jobRows = new Map<string, JobRow>();

function jobStatusText(job: DownloadJob): string {
  switch (job.status) {
    case 'starting':
      return 'Preparando…';
    case 'downloading': {
      const parts = [job.percent !== undefined ? `${Math.floor(job.percent)} %` : 'Descargando'];
      if (job.speed) parts.push(formatSpeed(job.speed));
      if (job.eta !== undefined && job.eta > 0) parts.push(formatEta(job.eta));
      return parts.join(' · ');
    }
    case 'processing':
      return processingText(job);
    case 'done':
      return `Guardado${job.size ? ` · ${formatSize(job.size)}` : ''}`;
    case 'cancelled':
      return 'Cancelada';
    case 'error':
      return job.error ?? 'No se pudo descargar';
  }
}

function createJobRow(job: DownloadJob): JobRow {
  const row = el('li', 'job');
  row.dataset.id = job.id;
  const top = el('div', 'job-top');
  const name = el('span', 'name', job.name);
  const button = el('button', 'link');
  button.type = 'button';
  button.addEventListener('click', () => {
    const action = button.dataset.action;
    if (action === 'cancel') void ask({ type: 'cancel', jobId: job.id });
    else if (action === 'reveal') void ask({ type: 'reveal', jobId: job.id });
  });
  top.append(name, button);
  const bar = el('progress');
  bar.max = 100;
  const status = el('div', 'meta');
  row.append(top, bar, status);
  return { row, status, bar, button };
}

function renderJobs(jobs: DownloadJob[]): void {
  const alive = new Set(jobs.map((j) => j.id));
  for (const [id, entry] of jobRows) {
    if (alive.has(id)) continue;
    entry.row.remove();
    jobRows.delete(id);
  }

  jobs.forEach((job, index) => {
    let entry = jobRows.get(job.id);
    if (!entry) {
      entry = createJobRow(job);
      jobRows.set(job.id, entry);
    }
    if (jobList.children[index] !== entry.row) jobList.insertBefore(entry.row, jobList.children[index] ?? null);

    const { row, status, bar, button } = entry;
    row.dataset.status = job.status;
    row.title = job.path ?? '';
    status.textContent = jobStatusText(job);
    status.classList.toggle('warn', job.status === 'error');

    bar.hidden = !isActive(job);
    if (job.status === 'downloading' && job.percent !== undefined) bar.value = job.percent;
    else bar.removeAttribute('value'); // barra indeterminada

    const action = isActive(job) ? 'cancel' : job.status === 'done' ? 'reveal' : '';
    button.hidden = action === '';
    button.dataset.action = action;
    button.textContent = action === 'cancel' ? 'Cancelar' : 'Abrir carpeta';
  });

  jobsSection.hidden = jobs.length === 0;
  noJobs.hidden = jobs.length > 0;
  clearButton.hidden = !jobs.some((j) => !isActive(j));
  // El contador de la pestaña cuenta las que están en marcha.
  setCount(countDownloads, jobs.filter(isActive).length);
}

// --- Inspección de la página -------------------------------------------------

/** Mira todos los frames de la pestaña: qué vídeos e iframes hay, y si tenemos permiso. */
async function inspectPage(): Promise<void> {
  // Apagado no se mira la página, ni siquiera a petición del popup.
  if (tabId === undefined || !enabled) return;
  const hasPermission = await browser.permissions.contains(ALL_SITES).catch(() => false);
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: deepScan,
    });
    const frames = results
      .map((r) => r.result as FrameReport | null | undefined)
      .filter((r): r is FrameReport => Boolean(r))
      .sort((a, b) => Number(b.top) - Number(a.top));
    page = { hasPermission, frames };
  } catch (err) {
    page = { hasPermission, frames: [], error: err instanceof Error ? err.message : String(err) };
  }
  if (!nameEdited) {
    const top = page.frames.find((f) => f.top);
    nameInput.value = proposeName(top?.title, state.pageUrl || tabUrl);
  }
  render();
}

async function target(): Promise<{ id: number | undefined; url: string }> {
  // `?tab=<id>` permite abrir el popup como página normal apuntando a otra pestaña (pruebas).
  const forced = new URLSearchParams(location.search).get('tab');
  if (forced !== null && /^\d+$/.test(forced)) {
    const tab = await browser.tabs.get(Number(forced)).catch(() => null);
    return { id: Number(forced), url: tab?.url ?? '' };
  }
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  return { id: active?.id, url: active?.url ?? '' };
}

powerButton.addEventListener('click', () => void setPower(!enabled));
$<HTMLButtonElement>('#power-on').addEventListener('click', () => void setPower(true));
nameInput.addEventListener('input', () => (nameEdited = true));
tryPage.addEventListener('click', async () => {
  tryPage.disabled = true;
  tryPageError.hidden = true;
  const response = await ask({ type: 'download-page', tabId: tabId!, name: nameInput.value });
  tryPage.disabled = false;
  if (response.ok) {
    setTab('downloads');
  } else {
    tryPageError.textContent = response.error;
    tryPageError.hidden = false;
  }
});
clearButton.addEventListener('click', () => void ask({ type: 'clear-finished' }));

copyButton.addEventListener('click', async () => {
  try {
    await inspectPage();
    await navigator.clipboard.writeText(diagnostic.textContent ?? '');
    copyButton.textContent = 'Copiado';
  } catch {
    copyButton.textContent = 'No se pudo copiar';
  }
  setTimeout(() => (copyButton.textContent = 'Copiar diagnóstico'), 1500);
});

async function main(): Promise<void> {
  settings = await readSettings().catch(() => DEFAULT_SETTINGS);
  enabled = settings.enabled;
  os = await browser.runtime
    .getPlatformInfo()
    .then((info) => osFromPlatform(info.os))
    .catch((): Os => 'other');
  watchSettings((next) => {
    const powerChanged = next.enabled !== enabled;
    settings = next;
    enabled = next.enabled;
    if (powerChanged && !enabled) {
      state = emptyTab(tabUrl);
      page = undefined;
    }
    render();
    if (powerChanged && enabled) void inspectPage();
  });

  watchJobs(renderJobs);
  renderJobs(await readJobs());

  void ask({ type: 'helper-status' }).then((response) => {
    helper = response.ok ? response.helper : { available: false, error: response.error };
    renderList(true);
    render();
  });

  ({ id: tabId, url: tabUrl } = await target());
  if (tabId === undefined) {
    render();
    return;
  }
  watchTab(tabId, (next) => {
    state = next;
    render();
  });
  state = await readTab(tabId);
  render();
  await inspectPage();
}

void main();
