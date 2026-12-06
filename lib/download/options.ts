import type { Settings } from '../settings';
import type { AudioFormat, DocFormat, DownloadMode, HelperFeature, HelperStatus, VideoContainer } from '../types';

/**
 * Qué se le pide al ayudante además de la URL: solo audio, contenedor,
 * subtítulos, idioma del audio, o que lo que baja es un documento. Todo sale de
 * los ajustes y de lo que el usuario eligió en el popup, y solo se pide lo que
 * el ayudante instalado anuncia que sabe hacer: uno antiguo ignoraría el campo
 * y bajaría otra cosa sin avisar.
 */

export const supports = (helper: HelperStatus | undefined, feature: HelperFeature): boolean =>
  helper?.available === true && (helper.features ?? []).includes(feature);

/** Lo que esta versión de la extensión sabe pedir, con el nombre que se le da al usuario. */
const FEATURE_NAMES: ReadonlyArray<readonly [HelperFeature, string]> = [
  ['audio', 'solo audio'],
  ['container', 'MKV'],
  ['subtitles', 'subtítulos'],
  ['folder', 'elegir la carpeta'],
  ['documents', 'presentaciones y documentos'],
  ['audiolang', 'idioma del audio'],
  ['queue', 'cola de descargas'],
];

/** Lo que el ayudante instalado no sabe hacer todavía. Vacío si está al día (o si no responde). */
export function missingFeatures(helper: HelperStatus | undefined): string[] {
  if (helper?.available !== true) return [];
  return FEATURE_NAMES.filter(([feature]) => !supports(helper, feature)).map(([, name]) => name);
}

/** El ayudante responde, pero es anterior a lo que trae esta versión. */
export const helperOutdated = (helper: HelperStatus | undefined): boolean => missingFeatures(helper).length > 0;

export const OUTDATED_HINT =
  'Tu ayudante local es de una versión anterior y no sabe hacerlo. Actualízalo: descarga la última versión y vuelve a ejecutar el instalador.';

export interface Choice {
  mode: DownloadMode;
  /** Tope de calidad; `undefined` es la mejor. No cuenta en solo audio. */
  maxHeight?: number;
  /** Idioma del audio elegido para este vídeo. Sin él, los de los ajustes. */
  audioLang?: string;
}

export interface HostOptions {
  maxHeight?: number;
  mode?: DownloadMode;
  audioFormat?: AudioFormat;
  container?: VideoContainer;
  subtitles?: string[];
  audioLangs?: string[];
  document?: { format: DocFormat };
  queue?: boolean;
}

export type Resolved = { ok: true; options: HostOptions } | { ok: false; error: string };

const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;

/** Lo que vale para cualquier descarga: el idioma del audio y esperar turno si hay muchas. */
function common(choice: Pick<Choice, 'audioLang'>, settings: Settings, helper: HelperStatus): HostOptions {
  const options: HostOptions = {};
  const picked = typeof choice.audioLang === 'string' ? choice.audioLang.toLowerCase() : '';
  const langs = LANGUAGE.test(picked) ? [picked] : settings.audioLangs;
  if (langs.length > 0 && supports(helper, 'audiolang')) options.audioLangs = [...langs];
  // Un ayudante que no sabe hacer cola rechaza la cuarta descarga, como siempre.
  if (supports(helper, 'queue')) options.queue = true;
  return options;
}

export function hostOptions(choice: Choice, settings: Settings, helper: HelperStatus): Resolved {
  if (choice.mode === 'audio') {
    if (!supports(helper, 'audio')) return { ok: false, error: `No se puede guardar solo el audio. ${OUTDATED_HINT}` };
    if (helper.ffmpeg === false) {
      return { ok: false, error: 'Para guardar solo el audio hace falta ffmpeg, y el ayudante no lo encuentra.' };
    }
    return { ok: true, options: { mode: 'audio', audioFormat: settings.audioFormat, ...common(choice, settings, helper) } };
  }
  const options: HostOptions = common(choice, settings, helper);
  if (typeof choice.maxHeight === 'number' && Number.isFinite(choice.maxHeight)) {
    options.maxHeight = Math.round(choice.maxHeight);
  }
  // Lo que no es el valor de siempre solo se pide a quien lo entiende; si no, se queda en MP4 sin subtítulos.
  if (settings.container !== 'mp4' && supports(helper, 'container')) options.container = settings.container;
  if (settings.subtitles.length > 0 && supports(helper, 'subtitles')) options.subtitles = [...settings.subtitles];
  return { ok: true, options };
}

/** Lo que se pide para guardar un documento: no pasa por yt-dlp, así que nada de calidades. */
export function documentOptions(format: DocFormat, helper: HelperStatus): Resolved {
  if (!supports(helper, 'documents')) {
    return { ok: false, error: `No se pueden guardar presentaciones ni documentos. ${OUTDATED_HINT}` };
  }
  return { ok: true, options: { document: { format }, ...(supports(helper, 'queue') ? { queue: true } : {}) } };
}

/**
 * Qué idioma de audio sale marcado en un vídeo que ofrece varios: el primero de
 * los preferidos que el vídeo tenga. Sin preferencia, o si no tiene ninguno,
 * `undefined`: la pista que el vídeo traiga por defecto.
 */
export function defaultAudioLang(offered: readonly string[], preferred: readonly string[]): string | undefined {
  for (const want of preferred) {
    const match = offered.find((lang) => lang === want || lang.startsWith(`${want}-`) || want.startsWith(`${lang}-`));
    if (match) return match;
  }
  return undefined;
}

/**
 * Qué tecla de calidad sale marcada: la mayor de las que hay que no pase del
 * tope de los ajustes. Sin tope, o si todas lo superan, "la mejor" (`undefined`).
 */
export function defaultHeight(offered: readonly number[], cap: number | null): number | undefined {
  if (cap === null) return undefined;
  const fitting = offered.filter((height) => height <= cap);
  return fitting.length > 0 ? Math.max(...fitting) : undefined;
}
