import '../popup/style.css';
import './style.css';
import { browser } from 'wxt/browser';
import { helperOutdated, missingFeatures, supports } from '@/lib/download/options';
import { LOW_SPACE_BYTES, folderLabel, freeSpaceLabel } from '@/lib/format';
import { PROJECT_URL, gestureKey, helperMissingHint, osFromPlatform } from '@/lib/hints';
import {
  AUDIO_FORMATS,
  CONTAINERS,
  DEFAULT_SETTINGS,
  MAX_AUDIO_LANGS,
  QUALITY_CHOICES,
  parseLanguages,
  readSettings,
  watchSettings,
  writeSettings,
  type Settings,
} from '@/lib/settings';
import type { HelperStatus, Os, PopupRequest, PopupResponse } from '@/lib/types';

// Solo cableado: cada control escribe su ajuste en cuanto cambia. Los ajustes
// viven en storage.local (lib/settings.ts) y los leen el popup y el background.

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

const saved = $('#saved');
const subtitles = $<HTMLInputElement>('#subtitles');
const audioLangs = $<HTMLInputElement>('#audio-langs');
const gesture = $<HTMLInputElement>('#gesture');
const facts = $('#helper');
const folderNote = $('#folder-note');
const outdated = $('#outdated');
const folderPath = $('#folder-path');
const folderFree = $('#folder-free');
const folderPick = $<HTMLButtonElement>('#folder-pick');
const folderOpen = $<HTMLButtonElement>('#folder-open');
const folderForm = $<HTMLFormElement>('#folder-form');
const folderInput = $<HTMLInputElement>('#folder-input');
const folderUse = $<HTMLButtonElement>('#folder-use');
const folderExample = $('#folder-example');
const folderRecentRow = $('#folder-recent-row');
const folderRecent = $('#folder-recent');
const folderMessage = $('#folder-message');

let settings: Settings = DEFAULT_SETTINGS;
let os: Os = 'other';
let savedTimer: ReturnType<typeof setTimeout> | undefined;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function save(patch: Partial<Settings>): Promise<void> {
  settings = await writeSettings(patch);
  render();
  saved.hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.hidden = true), 1500);
}

/** Un grupo de teclas donde siempre hay exactamente una marcada. */
function keys<T>(
  selector: string,
  options: ReadonlyArray<{ label: string; value: T }>,
  current: () => T,
  pick: (value: T) => Partial<Settings>,
): () => void {
  const group = $(selector);
  const buttons = options.map((option) => {
    const key = el('button', 'quality', option.label);
    key.type = 'button';
    key.addEventListener('click', () => void save(pick(option.value)));
    group.append(key);
    return { key, value: option.value };
  });
  return () => {
    for (const { key, value } of buttons) key.setAttribute('aria-pressed', String(value === current()));
  };
}

const groups = [
  keys(
    '#mode',
    [
      { label: 'Vídeo', value: 'video' as const },
      { label: 'Solo audio', value: 'audio' as const },
    ],
    () => settings.mode,
    (mode) => ({ mode }),
  ),
  keys<number | null>(
    '#quality',
    [{ label: 'La mejor', value: null }, ...QUALITY_CHOICES.map((height) => ({ label: `${height}p`, value: height }))],
    () => settings.maxHeight,
    (maxHeight) => ({ maxHeight }),
  ),
  keys(
    '#container',
    CONTAINERS.map((value) => ({ label: value.toUpperCase(), value })),
    () => settings.container,
    (container) => ({ container }),
  ),
  keys(
    '#audio',
    AUDIO_FORMATS.map((value) => ({ label: value === 'opus' ? 'Opus' : value.toUpperCase(), value })),
    () => settings.audioFormat,
    (audioFormat) => ({ audioFormat }),
  ),
];

function render(): void {
  for (const refresh of groups) refresh();
  // Mientras se escribe no se pisa lo que hay en la caja.
  if (document.activeElement !== subtitles) subtitles.value = settings.subtitles.join(', ');
  if (document.activeElement !== audioLangs) audioLangs.value = settings.audioLangs.join(', ');
  gesture.checked = settings.gesture;
  $('#gesture-key').textContent = gestureKey(os);
}

subtitles.addEventListener('change', () => void save({ subtitles: parseLanguages(subtitles.value) }));
subtitles.addEventListener('blur', () => (subtitles.value = settings.subtitles.join(', ')));
audioLangs.addEventListener('change', () => void save({ audioLangs: parseLanguages(audioLangs.value, MAX_AUDIO_LANGS) }));
audioLangs.addEventListener('blur', () => (audioLangs.value = settings.audioLangs.join(', ')));
gesture.addEventListener('change', () => void save({ gesture: gesture.checked }));

// --- Carpeta de destino ------------------------------------------------------
//
// La carpeta la guarda el ayudante, que es quien escribe en ella y quien abre el
// diálogo del sistema: una extensión no puede enseñar un selector de carpetas.

const FOLDER_EXAMPLE: Record<Os, string> = {
  linux: 'Una ruta completa, por ejemplo /home/tu-usuario/Vídeos/Cursos',
  mac: 'Una ruta completa, por ejemplo /Users/tu-usuario/Movies/Cursos',
  win: 'Una ruta completa, por ejemplo D:\\Vídeos\\Cursos',
  other: 'Una ruta completa',
};

/** Lo último que dijo el ayudante. */
let helper: HelperStatus | undefined;
let folderBusy = false;

async function ask(request: PopupRequest): Promise<PopupResponse> {
  try {
    const response = (await browser.runtime.sendMessage(request)) as PopupResponse | undefined;
    return response ?? { ok: false, error: 'La extensión no respondió.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function folderSays(text: string, state: 'ok' | 'warn' | 'info' = 'info'): void {
  folderMessage.textContent = text;
  folderMessage.hidden = text === '';
  folderMessage.dataset.state = state;
  folderMessage.classList.toggle('warn', state === 'warn');
}

function renderFolder(): void {
  const usable = supports(helper, 'folder');
  const folder = helper?.available ? helper.outDir : undefined;
  folderPath.textContent = folder ?? (helper ? 'El ayudante local no está instalado' : 'Preguntando al ayudante…');
  const free = freeSpaceLabel(helper?.freeBytes);
  const low = typeof helper?.freeBytes === 'number' && helper.freeBytes < LOW_SPACE_BYTES;
  folderFree.textContent = free ? (low ? `Queda poco sitio: ${free}` : `Quedan ${free}`) : '';
  folderFree.classList.toggle('warn', low);

  folderPick.hidden = !usable || helper?.picker !== true;
  folderOpen.hidden = !usable;
  folderForm.hidden = !usable;
  folderPick.disabled = folderUse.disabled = folderBusy;
  folderPick.textContent = folderBusy ? 'Eligiendo…' : 'Elegir carpeta…';
  folderExample.textContent = FOLDER_EXAMPLE[helper?.platform ?? os];

  const recent = usable ? (helper?.recentDirs ?? []) : [];
  folderRecentRow.hidden = recent.length === 0;
  folderRecent.replaceChildren(
    ...recent.map((path) => {
      const key = el('button', 'quality', folderLabel(path));
      key.type = 'button';
      key.title = path;
      key.disabled = folderBusy;
      key.addEventListener('click', () => void changeFolder(path));
      return key;
    }),
  );

  // Con un ayudante anterior la carpeta solo se cambia a mano, en su configuración.
  folderNote.replaceChildren();
  folderNote.hidden = !(helper?.available && !usable);
  if (!folderNote.hidden) {
    folderNote.append(
      'Tu ayudante local es de una versión anterior y no sabe cambiar de carpeta desde aquí. Actualízalo o edita ',
      el('code', undefined, 'outDir'),
      ' en ',
      el('code', undefined, CONFIG_FILE[helper?.platform ?? 'linux']),
      '.',
    );
  }
}

/** Cambia la carpeta: a `path`, o con el diálogo del sistema si no se da ninguna. */
async function changeFolder(path?: string): Promise<void> {
  if (folderBusy) return;
  folderBusy = true;
  folderSays(path === undefined ? 'Elige la carpeta en la ventana que se ha abierto.' : '');
  renderFolder();
  const response = await ask(path === undefined ? { type: 'pick-folder' } : { type: 'set-folder', path });
  folderBusy = false;
  if (!response.ok) {
    folderSays(response.error, 'warn');
  } else {
    if (response.folder && helper) helper = { ...helper, ...response.folder };
    folderSays(response.cancelled ? '' : 'Carpeta cambiada. Lo que bajes a partir de ahora va ahí.', 'ok');
    if (!response.cancelled) folderInput.value = '';
  }
  renderFolder();
  if (helper) renderHelper(helper);
}

folderPick.addEventListener('click', () => void changeFolder());
folderOpen.addEventListener('click', () => void ask({ type: 'open-folder' }));
folderForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const path = folderInput.value.trim();
  if (path === '') folderSays('Escribe la ruta de la carpeta.', 'warn');
  else void changeFolder(path);
});

// --- Ayudante local ----------------------------------------------------------

const CONFIG_FILE: Record<Os, string> = {
  linux: '~/.config/offloader/config.json',
  mac: '~/Library/Application Support/Offloader/config.json',
  win: '%APPDATA%\\Offloader\\config.json',
  other: 'config.json',
};
const SYSTEM_NAME: Record<Os, string> = { linux: 'Linux', mac: 'macOS', win: 'Windows', other: 'desconocido' };

function fact(label: string, value: string, warn = false): void {
  const term = el('dt', undefined, label);
  const detail = el('dd', undefined, value);
  if (warn) detail.dataset.state = 'warn';
  facts.append(term, detail);
}

function renderHelper(helper: HelperStatus): void {
  facts.replaceChildren();
  outdated.hidden = true;
  if (!helper.available) {
    fact('Estado', `No está instalado. ${helperMissingHint(os)}`, true);
    return;
  }
  const system = helper.platform ?? 'linux';
  fact('Estado', `Instalado, versión ${helper.version ?? 'desconocida'} (${SYSTEM_NAME[system]})`);
  fact('yt-dlp', helper.ytDlp ?? helper.problem ?? 'No lo encuentra', !helper.ytDlp);
  fact('ffmpeg', helper.ffmpeg ? 'Sí' : 'No lo encuentra', !helper.ffmpeg);
  fact('Vídeo cifrado (AES-128)', helper.crypto ? 'Puede descifrarlo' : 'No puede: falta pycryptodomex', helper.crypto === false);
  fact('Aislamiento', helper.sandbox ? 'yt-dlp y ffmpeg corren aislados' : 'Sin aislar');
  fact('Presentaciones y documentos', supports(helper, 'documents') ? 'Sí' : 'No: hay que actualizarlo', !supports(helper, 'documents'));
  fact('Configuración', CONFIG_FILE[system]);

  if (helperOutdated(helper)) {
    outdated.textContent = `Tu ayudante local es de una versión anterior. Hasta que lo actualices no funcionará: ${missingFeatures(helper).join(', ')}. Descarga la última versión y vuelve a ejecutar el instalador.`;
    outdated.hidden = false;
  }
}

async function askHelper(): Promise<HelperStatus> {
  try {
    const request: PopupRequest = { type: 'helper-status' };
    const response = (await browser.runtime.sendMessage(request)) as PopupResponse | undefined;
    if (response?.ok && response.helper) return response.helper;
    return { available: false, error: response && !response.ok ? response.error : 'La extensión no respondió' };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  $('#version').textContent = `Offloader ${browser.runtime.getManifest().version}`;
  $<HTMLAnchorElement>('#project').href = PROJECT_URL;
  os = await browser.runtime
    .getPlatformInfo()
    .then((info) => osFromPlatform(info.os))
    .catch((): Os => 'other');
  settings = await readSettings().catch(() => DEFAULT_SETTINGS);
  render();
  watchSettings((next) => {
    settings = next;
    render();
  });
  fact('Estado', 'Preguntando al ayudante…');
  renderFolder();
  helper = await askHelper();
  renderHelper(helper);
  renderFolder();
}

void main();
