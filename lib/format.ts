import type { Candidate, Variant } from './types';
import { docKindLabel } from './detect/docs';
import { providerById } from './detect/embeds';
import { pageProviderById } from './detect/pages';

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} GB`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatSize(bytesPerSecond)}/s`;
}

/** Tiempo restante en palabras: "quedan 40 s", "quedan 3 min", "queda 1 h 5 min". */
export function formatEta(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `quedan ${total} s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `quedan ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours === 1 ? 'queda' : 'quedan'} ${hours} h${rest > 0 ? ` ${rest} min` : ''}`;
}

/** Alturas distintas de un manifiesto, de mayor a menor. Para el selector de calidad. */
export function qualityOptions(variants: readonly Variant[]): number[] {
  return [...new Set(variants.map((v) => v.height).filter((h): h is number => !!h))].sort((a, b) => b - a);
}

/** "1080p · 720p", o el bitrate si el manifiesto no da resoluciones. */
export function qualityLabel(variants: readonly Variant[], separator = ' · '): string {
  const heights = [...new Set(variants.map((v) => v.height).filter((h): h is number => !!h))];
  if (heights.length > 0) return heights.map((h) => `${h}p`).join(separator);
  const rates = [...new Set(variants.map((v) => v.bandwidth).filter((b): b is number => !!b))];
  return rates.map((b) => `${Math.round(b / 1000)} kbps`).join(separator);
}

export function kindLabel(candidate: Candidate): string {
  switch (candidate.kind) {
    case 'hls':
      return 'HLS';
    case 'dash':
      return 'DASH';
    case 'direct':
      return 'Archivo';
    case 'embed':
      return providerById(candidate.provider)?.label ?? 'Incrustado';
    case 'page':
      return pageProviderById(candidate.provider)?.label ?? 'Página';
    case 'doc':
      return candidate.format ? docKindLabel(candidate.format) : 'Documento';
  }
}

/**
 * Una carpeta en corto, para donde no cabe la ruta entera: sus dos últimos
 * tramos ("Vídeos › Offloader"). La ruta completa va aparte, en el `title`.
 */
export function folderLabel(path: string | undefined): string {
  if (!path) return '';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length === 0 ? path : parts.slice(-2).join(' › ');
}

/** "quedan 120 GB libres", o vacío si el ayudante no lo sabe. */
export function freeSpaceLabel(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  return `${formatSize(bytes)} libres`;
}

/** Por debajo de esto conviene avisar antes de bajar una película. */
export const LOW_SPACE_BYTES = 2 * 1024 * 1024 * 1024;

/** Nombre corto para la lista: el último tramo de la ruta, o el host si no dice nada. */
export function shortName(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    if (!last) return u.host;
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return url;
  }
}

/** Nombre de un archivo sin su carpeta, venga la ruta de Linux, de macOS o de Windows. */
export function baseName(path: string | undefined): string {
  if (!path) return '';
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
