import { browser } from 'wxt/browser';
import type { AudioFormat, DownloadMode, VideoContainer } from './types';

/** Ajustes del usuario. Viven en `storage.local`: sobreviven a reiniciar el navegador. */
export interface Settings {
  /** Interruptor general. Apagado, Offloader no observa ni guarda nada. */
  enabled: boolean;
  /** Alt + doble clic sobre un vídeo lo descarga. */
  gesture: boolean;
  /** Tope de calidad por defecto, en píxeles de alto. `null`: la mejor que haya. */
  maxHeight: number | null;
  /** Qué se guarda si no se dice otra cosa: el vídeo o solo su audio. */
  mode: DownloadMode;
  audioFormat: AudioFormat;
  container: VideoContainer;
  /** Idiomas de los subtítulos que se incrustan en el vídeo. Vacío: ninguno. */
  subtitles: string[];
  /** Idiomas preferidos para el audio, por orden. Vacío: la pista que el vídeo traiga por defecto. */
  audioLangs: string[];
}

export const QUALITY_CHOICES: readonly number[] = [2160, 1440, 1080, 720, 480, 360];
export const AUDIO_FORMATS: readonly AudioFormat[] = ['mp3', 'm4a', 'opus'];
export const CONTAINERS: readonly VideoContainer[] = ['mp4', 'mkv'];
export const MAX_SUBTITLE_LANGS = 6;
export const MAX_AUDIO_LANGS = 4;

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  gesture: true,
  maxHeight: null,
  mode: 'video',
  audioFormat: 'mp3',
  container: 'mp4',
  subtitles: [],
  audioLangs: [],
};

const KEY = 'settings';
const LANG = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;

/**
 * Idiomas escritos por el usuario ("es, EN pt-BR") → códigos válidos sin repetir.
 * Lo que no parece un código de idioma se descarta: esto acaba en una orden de yt-dlp.
 */
export function parseLanguages(input: unknown, max = MAX_SUBTITLE_LANGS): string[] {
  const parts = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\s,;]+/) : [];
  const langs: string[] = [];
  for (const part of parts) {
    const lang = typeof part === 'string' ? part.trim().toLowerCase() : '';
    if (LANG.test(lang) && lang !== 'all' && !langs.includes(lang)) langs.push(lang);
  }
  return langs.slice(0, max);
}

/** Convierte lo guardado (que puede venir de otra versión, o estar roto) en ajustes válidos. */
export function normalizeSettings(raw: unknown): Settings {
  const stored = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const flag = (key: 'enabled' | 'gesture'): boolean =>
    typeof stored[key] === 'boolean' ? (stored[key] as boolean) : DEFAULT_SETTINGS[key];
  const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback;
  return {
    enabled: flag('enabled'),
    gesture: flag('gesture'),
    maxHeight: QUALITY_CHOICES.includes(stored.maxHeight as number) ? (stored.maxHeight as number) : null,
    mode: oneOf(stored.mode, ['video', 'audio'], DEFAULT_SETTINGS.mode),
    audioFormat: oneOf(stored.audioFormat, AUDIO_FORMATS, DEFAULT_SETTINGS.audioFormat),
    container: oneOf(stored.container, CONTAINERS, DEFAULT_SETTINGS.container),
    subtitles: parseLanguages(stored.subtitles),
    audioLangs: parseLanguages(stored.audioLangs, MAX_AUDIO_LANGS),
  };
}

export async function readSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(KEY);
  return normalizeSettings(stored[KEY]);
}

// Guardar es leer, mezclar y escribir. Dos cambios seguidos en la misma página
// (salir de la caja de idiomas pulsando una tecla) leerían los dos lo antiguo y
// el segundo borraría al primero: por eso van en fila, de uno en uno.
let pending: Promise<unknown> = Promise.resolve();

export function writeSettings(patch: Partial<Settings>): Promise<Settings> {
  const write = pending.then(async () => {
    const next = normalizeSettings({ ...(await readSettings()), ...patch });
    await browser.storage.local.set({ [KEY]: next });
    return next;
  });
  // Un guardado que falla no deja atascados a los siguientes.
  pending = write.catch(() => undefined);
  return write;
}

/** Avisa cuando cambian los ajustes. Devuelve la función para dejar de escuchar. */
export function watchSettings(onChange: (settings: Settings) => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    const change = changes[KEY];
    if (area !== 'local' || !change) return;
    onChange(normalizeSettings(change.newValue));
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
