import type { CandidateKind, StreamKind } from '../types';

export interface ResponseInfo {
  url: string;
  contentType?: string;
  /** Tamaño total si se conoce. */
  size?: number;
}

const HLS_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);
const DASH_TYPES = new Set(['application/dash+xml']);

/** Trozos de un stream: se descargan a través del manifiesto, no uno a uno. */
const SEGMENT_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'audio/mp4', 'audio/aac']);
const SEGMENT_EXTS = new Set(['ts', 'm4s', 'm4f', 'm4a', 'cmfv', 'cmfa', 'aac', 'vtt', 'webvtt', 'key']);

const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'flv']);
const OPAQUE_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

/** Por debajo de esto un "vídeo" suele ser una miniatura animada o un píxel de seguimiento. */
export const MIN_DIRECT_SIZE = 256 * 1024;

export function extensionOf(pathname: string): string {
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  const dot = last.lastIndexOf('.');
  return dot === -1 ? '' : last.slice(dot + 1).toLowerCase();
}

function normalizeType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

/** Decide si una respuesta es un vídeo descargable y de qué tipo. `null` = ignorar. */
export function classify(info: ResponseInfo): StreamKind | null {
  let url: URL;
  try {
    url = new URL(info.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  const ext = extensionOf(url.pathname);
  const type = normalizeType(info.contentType);

  if (ext === 'm3u8' || HLS_TYPES.has(type)) return 'hls';
  if (ext === 'mpd' || DASH_TYPES.has(type)) return 'dash';
  if (SEGMENT_EXTS.has(ext) || SEGMENT_TYPES.has(type)) return null;

  const isVideo = type.startsWith('video/') || (VIDEO_EXTS.has(ext) && OPAQUE_TYPES.has(type));
  if (!isVideo) return null;
  if (info.size !== undefined && info.size < MIN_DIRECT_SIZE) return null;
  return 'direct';
}

/**
 * Tamaño total de la respuesta. En respuestas parciales (206) `Content-Length`
 * es el del trozo, así que manda el total de `Content-Range`.
 */
export function sizeFromHeaders(
  contentLength: string | undefined,
  contentRange: string | undefined,
): number | undefined {
  const total = contentRange?.match(/\/\s*(\d+)\s*$/)?.[1];
  const raw = total ?? contentLength;
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return undefined;
  return Number(raw);
}

/** Clave de deduplicación: misma URL (sin fragmento) y mismo tipo = mismo candidato. */
export function candidateId(kind: CandidateKind, url: string): string {
  const hash = url.indexOf('#');
  return `${kind}:${hash === -1 ? url : url.slice(0, hash)}`;
}

/** Origen + ruta, sin query ni fragmento. Para comparar URLs cuyo token cambia. */
export function pathKey(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}
