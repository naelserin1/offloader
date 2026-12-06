import type { FrameReport, PageReport, TabState } from './types';
import { drmLabel } from './detect/drm';
import { candidateDrm, tabDrm, visibleCandidates, visibleDocs } from './detect/state';
import { formatSize, kindLabel, qualityLabel } from './format';

/** Cuántos grupos de peticiones se enseñan en el diagnóstico. */
const SEEN_SHOWN = 15;
/** Cuántos documentos se listan: un temario puede tener decenas. */
const DOCS_SHOWN = 10;
const SOURCE_NAMES = { network: 'visto en red', dom: 'visto en el DOM', page: 'la propia página' } as const;

/**
 * URL apta para pegar en un chat: sin query ni fragmento, y con los tramos de
 * ruta que parecen identificadores o tokens sustituidos. Conserva host y
 * extensión, que es lo que dice qué reproductor y qué formato hay detrás.
 */
export function redactUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '<url no válida>';
  }
  const path = u.pathname
    .split('/')
    .map((segment) => {
      if (segment.length <= 16 || !/\d/.test(segment)) return segment;
      const ext = segment.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? '';
      return `<oculto>${ext}`;
    })
    .join('/');
  return `${u.origin}${path}${u.search ? '?…' : ''}`;
}

export interface DiagnosticMeta {
  version: string;
  userAgent: string;
}

function describeFrame(frame: FrameReport): string {
  const parts = [
    frame.top ? 'principal' : 'iframe',
    frame.host || 'sin host',
    `content script ${frame.contentScript ? 'sí' : 'NO'}`,
  ];
  const videos = frame.videos.map((v) => {
    const bits: string[] = [v.source];
    if (v.eme) bits.push('EME');
    if (v.width && v.height) bits.push(`${v.width}x${v.height}`);
    if (v.duration !== null) bits.push(`${Math.round(v.duration / 60)} min`);
    if (v.inShadow) bits.push('shadow DOM');
    return bits.join(' ');
  });
  parts.push(`<video>: ${videos.length}${videos.length > 0 ? ` (${videos.join('; ')})` : ''}`);
  if (frame.iframeHosts.length > 0) parts.push(`iframes: ${frame.iframeHosts.join(', ')}`);
  return parts.join(' · ');
}

/**
 * Texto del botón "Copiar diagnóstico". No incluye cookies, tokens, queries ni
 * rutas de las peticiones: de ellas solo host, tipo de contenido y extensión.
 */
export function buildDiagnostic(state: TabState, meta: DiagnosticMeta, page?: PageReport): string {
  // Firefox también dice "Gecko" en su user agent, así que se mira primero.
  const browser =
    meta.userAgent.match(/Firefox\/[\d.]+/)?.[0] ??
    meta.userAgent.match(/Chrom(?:e|ium)\/[\d.]+/)?.[0] ??
    'navegador desconocido';
  const frames = Object.values(state.frames);
  const total = (pick: (f: (typeof frames)[number]) => number) => frames.reduce((n, f) => n + pick(f), 0);
  const drm = tabDrm(state);
  const candidates = visibleCandidates(state);

  const lines = [
    `Offloader ${meta.version} · ${browser}`,
    `Página: ${redactUrl(state.pageUrl)}`,
    `DRM: ${drm.length > 0 ? drmLabel(drm) : 'no detectado'}` +
      (state.drmSignals.length > 0 ? ' (visto en la reproducción)' : ''),
    `Etiquetas <video>: ${total((f) => f.videoCount)} (por MSE: ${total((f) => f.mseCount)}, con EME: ${total((f) => f.emeCount)}) en ${frames.length} frame(s)`,
    `Candidatos: ${candidates.length}`,
  ];

  candidates.forEach((c, i) => {
    lines.push(`${i + 1}. ${kindLabel(c)} [${c.kind}] ${redactUrl(c.url)}`);
    const where = [
      c.frameId === 0 ? 'frame principal' : `iframe ${c.frameId}`,
      c.source === 'network' ? 'visto en red' : 'visto en el DOM',
    ];
    if (c.headers?.referer) where.push(`referer ${redactUrl(c.headers.referer)}`);
    if (c.contentType) where.push(c.contentType);
    if (c.size !== undefined) where.push(formatSize(c.size));
    lines.push(`   ${where.join(' · ')}`);

    if (c.manifest) {
      const m = c.manifest;
      const detail = [
        m.playlistType === 'master' ? 'lista maestra' : m.playlistType === 'media' ? 'lista simple' : 'MPD',
        `calidades: ${qualityLabel(m.variants, ', ') || 'sin datos'}`,
        `cifrado: ${m.encryption ?? 'ninguno'}`,
      ];
      lines.push(`   ${detail.join(' · ')}`);
    } else if (c.inspectError) {
      lines.push(`   manifiesto no leído: ${c.inspectError}`);
    }
    const own = candidateDrm(c);
    if (own.length > 0) lines.push(`   DRM: ${drmLabel(own)}`);
  });

  // De los documentos, tipo y dirección recortada. El texto del enlace no: lo escribe la página.
  const docs = visibleDocs(state);
  lines.push(`Documentos: ${docs.length}`);
  for (const entry of docs.slice(0, DOCS_SHOWN)) {
    const doc = entry.options[0]!;
    const formats = entry.options.map((c) => (c.format ?? '?').toUpperCase()).join('/');
    lines.push(`- ${formats} · ${SOURCE_NAMES[doc.source]} · ${redactUrl(doc.url)}`);
  }
  if (docs.length > DOCS_SHOWN) lines.push(`  … y ${docs.length - DOCS_SHOWN} más`);

  if (page) {
    lines.push(`Permiso para todos los sitios: ${page.hasPermission ? 'sí' : 'NO'}`);
    if (page.error) {
      lines.push(`Inspección de la página: no se pudo (${page.error})`);
    } else {
      lines.push(`Frames inspeccionados: ${page.frames.length}`);
      for (const frame of page.frames) lines.push(`- ${describeFrame(frame)}`);
    }
  }

  lines.push(`Peticiones vistas: ${state.seenTotal}`);
  for (const r of state.seen.slice(0, SEEN_SHOWN)) {
    lines.push(
      `  ${r.count} × ${r.type} · ${r.host} · ${r.contentType || 'sin tipo'} · ${r.ext ? `.${r.ext}` : 'sin extensión'}`,
    );
  }
  if (state.seen.length > SEEN_SHOWN) lines.push(`  … y ${state.seen.length - SEEN_SHOWN} grupos más`);

  return lines.join('\n');
}
