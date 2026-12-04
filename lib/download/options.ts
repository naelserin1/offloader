import type { Settings } from '../settings';
import type { AudioFormat, DownloadMode, HelperFeature, HelperStatus, VideoContainer } from '../types';

/**
 * Qué se le pide al ayudante además de la URL: solo audio, contenedor,
 * subtítulos. Todo sale de los ajustes y de lo que el usuario eligió en el
 * popup, y solo se pide lo que el ayudante instalado anuncia que sabe hacer:
 * uno antiguo ignoraría el campo y bajaría otra cosa sin avisar.
 */

export const supports = (helper: HelperStatus | undefined, feature: HelperFeature): boolean =>
  helper?.available === true && (helper.features ?? []).includes(feature);

/** El ayudante responde, pero es anterior a las opciones de esta versión. */
export const helperOutdated = (helper: HelperStatus | undefined): boolean =>
  helper?.available === true && !supports(helper, 'audio');

export const OUTDATED_HINT =
  'Tu ayudante local es de una versión anterior y no sabe hacerlo. Actualízalo: descarga la última versión y vuelve a ejecutar el instalador.';

export interface Choice {
  mode: DownloadMode;
  /** Tope de calidad; `undefined` es la mejor. No cuenta en solo audio. */
  maxHeight?: number;
}

export interface HostOptions {
  maxHeight?: number;
  mode?: DownloadMode;
  audioFormat?: AudioFormat;
  container?: VideoContainer;
  subtitles?: string[];
}

export type Resolved = { ok: true; options: HostOptions } | { ok: false; error: string };

export function hostOptions(choice: Choice, settings: Settings, helper: HelperStatus): Resolved {
  if (choice.mode === 'audio') {
    if (!supports(helper, 'audio')) return { ok: false, error: `No se puede guardar solo el audio. ${OUTDATED_HINT}` };
    if (helper.ffmpeg === false) {
      return { ok: false, error: 'Para guardar solo el audio hace falta ffmpeg, y el ayudante no lo encuentra.' };
    }
    return { ok: true, options: { mode: 'audio', audioFormat: settings.audioFormat } };
  }
  const options: HostOptions = {};
  if (typeof choice.maxHeight === 'number' && Number.isFinite(choice.maxHeight)) {
    options.maxHeight = Math.round(choice.maxHeight);
  }
  // Lo que no es el valor de siempre solo se pide a quien lo entiende; si no, se queda en MP4 sin subtítulos.
  if (settings.container !== 'mp4' && supports(helper, 'container')) options.container = settings.container;
  if (settings.subtitles.length > 0 && supports(helper, 'subtitles')) options.subtitles = [...settings.subtitles];
  return { ok: true, options };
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
