import '../popup/style.css';
import './style.css';
import { browser } from 'wxt/browser';
import { helperOutdated } from '@/lib/download/options';
import { PROJECT_URL, gestureKey, helperMissingHint, osFromPlatform } from '@/lib/hints';
import {
  AUDIO_FORMATS,
  CONTAINERS,
  DEFAULT_SETTINGS,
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
const gesture = $<HTMLInputElement>('#gesture');
const facts = $('#helper');
const folderNote = $('#folder-note');
const outdated = $('#outdated');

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
  gesture.checked = settings.gesture;
  $('#gesture-key').textContent = gestureKey(os);
}

subtitles.addEventListener('change', () => void save({ subtitles: parseLanguages(subtitles.value) }));
subtitles.addEventListener('blur', () => (subtitles.value = settings.subtitles.join(', ')));
gesture.addEventListener('change', () => void save({ gesture: gesture.checked }));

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
  folderNote.replaceChildren();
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
  fact('Carpeta de destino', helper.outDir ?? '');

  folderNote.append(
    'La carpeta de destino la decide el ayudante, no la extensión. Para cambiarla, edita ',
    el('code', undefined, 'outDir'),
    ' en ',
    el('code', undefined, CONFIG_FILE[system]),
    '.',
  );
  if (helperOutdated(helper)) {
    outdated.textContent =
      'Tu ayudante local es de una versión anterior: solo audio, MKV y subtítulos no funcionarán hasta que lo actualices. Descarga la última versión y vuelve a ejecutar el instalador.';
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
  renderHelper(await askHelper());
}

void main();
