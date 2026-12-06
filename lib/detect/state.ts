import type {
  Candidate,
  CandidateKind,
  DrmSystem,
  FrameScan,
  ManifestInfo,
  SeenRequest,
  TabState,
} from '../types';
import { candidateId, pathKey } from './classify';
import { docSpecs } from './docs';
import { mergeDrm } from './drm';
import { providerById } from './embeds';
import { matchPage } from './pages';

/**
 * Transformaciones puras del estado de una pestaña. Quien las persiste es
 * `store.ts`; aquí no se toca ninguna API del navegador.
 */

/** Tope de candidatos por pestaña, para que una página ruidosa no llene el almacenamiento. */
export const MAX_CANDIDATES = 40;

/** Los documentos se cuentan aparte: un temario con muchos PDF no deja sin sitio a los vídeos. */
export const MAX_DOCS = 80;

const isDoc = (candidate: Candidate): boolean => candidate.kind === 'doc';

/** Cuántos grupos de peticiones se guardan por pestaña. */
export const MAX_SEEN = 40;

export function emptyTab(pageUrl = ''): TabState {
  return { pageUrl, candidates: [], drmSignals: [], frames: {}, seen: [], seenTotal: 0 };
}

const seenKey = (r: SeenRequest) => `${r.host}|${r.type}|${r.contentType}|${r.ext}`;

/** Suma peticiones nuevas al recuento de la pestaña y se queda con los grupos más frecuentes. */
export function addSeen(state: TabState, fresh: readonly SeenRequest[]): TabState {
  if (fresh.length === 0) return state;
  const merged = new Map(state.seen.map((r) => [seenKey(r), r]));
  let added = 0;
  for (const r of fresh) {
    const key = seenKey(r);
    const before = merged.get(key);
    merged.set(key, before ? { ...before, count: before.count + r.count } : r);
    added += r.count;
  }
  const seen = [...merged.values()].sort((a, b) => b.count - a.count).slice(0, MAX_SEEN);
  return { ...state, seen, seenTotal: state.seenTotal + added };
}

/** Misma página = misma URL sin contar el fragmento. */
export function samePage(a: string, b: string): boolean {
  const strip = (u: string) => (u.includes('#') ? u.slice(0, u.indexOf('#')) : u);
  return strip(a) === strip(b);
}

function childKeys(state: TabState): Set<string> {
  const keys = new Set<string>();
  for (const c of state.candidates) {
    for (const key of c.manifest?.children ?? []) keys.add(key);
  }
  return keys;
}

export function addCandidate(state: TabState, candidate: Candidate): TabState {
  const existing = state.candidates.find((c) => c.id === candidate.id);
  if (existing) {
    // Lo visto por red manda sobre lo visto en el DOM: trae cabeceras y tamaño reales.
    const networkWins = candidate.source === 'network' && existing.source === 'dom';
    // El texto del enlace dice más que el nombre del archivo: si la página lo da, se queda.
    const label = (candidate.source === 'dom' ? candidate.label : undefined) ?? existing.label ?? candidate.label;
    const addsNothing =
      !networkWins &&
      label === existing.label &&
      (existing.size !== undefined || candidate.size === undefined) &&
      (existing.headers !== undefined || candidate.headers === undefined) &&
      (existing.contentType !== undefined || candidate.contentType === undefined);
    // Mismo objeto = nada que guardar. Importa en directos, que repiten la lista cada pocos segundos.
    if (addsNothing) return state;
    const base = networkWins ? candidate : existing;
    const other = networkWins ? existing : candidate;
    const merged: Candidate = {
      ...base,
      size: base.size ?? other.size,
      headers: base.headers ?? other.headers,
      contentType: base.contentType ?? other.contentType,
      ...(label !== undefined ? { label } : {}),
      manifest: existing.manifest,
      inspectError: existing.inspectError,
      detectedAt: existing.detectedAt,
    };
    return { ...state, candidates: state.candidates.map((c) => (c.id === candidate.id ? merged : c)) };
  }

  // Lista hija de un maestro que ya conocemos: no es un vídeo aparte.
  if (candidate.kind === 'hls' && childKeys(state).has(pathKey(candidate.url))) return state;
  const sameGroup = state.candidates.filter((c) => isDoc(c) === isDoc(candidate)).length;
  if (sameGroup >= (isDoc(candidate) ? MAX_DOCS : MAX_CANDIDATES)) return state;
  return { ...state, candidates: [...state.candidates, candidate] };
}

/**
 * Guarda lo leído de un manifiesto. `null` significa que el contenido no era un
 * manifiesto (p. ej. una página de error): el candidato se descarta.
 */
export function applyManifest(state: TabState, id: string, info: ManifestInfo | null): TabState {
  if (info === null) {
    return { ...state, candidates: state.candidates.filter((c) => c.id !== id) };
  }
  const children = new Set(info.children);
  const candidates = state.candidates
    .map((c): Candidate => {
      if (c.id !== id) return c;
      const { inspectError: _dropped, ...rest } = c;
      return { ...rest, manifest: info };
    })
    .filter((c) => c.id === id || !(c.kind === 'hls' && children.has(pathKey(c.url))));
  return { ...state, candidates };
}

export function applyInspectError(state: TabState, id: string, error: string): TabState {
  return {
    ...state,
    candidates: state.candidates.map((c) => (c.id === id ? { ...c, inspectError: error } : c)),
  };
}

/** Sustituye lo que un frame había declarado desde el DOM por su escaneo más reciente. */
export function setFrame(
  state: TabState,
  frameId: number,
  scan: FrameScan,
  domCandidates: Candidate[],
): TabState {
  const previous = new Map(state.candidates.map((c) => [c.id, c]));
  const kept = state.candidates.filter((c) => !(c.source === 'dom' && c.frameId === frameId));
  let next: TabState = {
    ...state,
    candidates: kept,
    frames: { ...state.frames, [String(frameId)]: scan },
  };
  for (const c of domCandidates) {
    const before = previous.get(c.id);
    next = addCandidate(
      next,
      before
        ? { ...c, manifest: before.manifest, inspectError: before.inspectError, detectedAt: before.detectedAt }
        : c,
    );
  }
  return next;
}

export function addDrmSignals(state: TabState, systems: readonly DrmSystem[]): TabState {
  return { ...state, drmSignals: mergeDrm(state.drmSignals, systems) };
}

const ORDER: Record<CandidateKind, number> = { page: 0, embed: 1, hls: 2, dash: 2, direct: 3, doc: 4 };

/**
 * Lo que sale de la dirección de la pestaña, sin depender de nada que diga la
 * página: la propia página como vídeo, si es de una plataforma que yt-dlp sabe
 * leer (YouTube, Vimeo…), y las formas de exportar un documento de Google.
 */
export function withPageCandidate(state: TabState, now: number): TabState {
  const provider = matchPage(state.pageUrl);
  const wanted: Candidate[] = [];
  if (provider) {
    wanted.push({
      id: candidateId('page', state.pageUrl),
      kind: 'page',
      url: state.pageUrl,
      frameId: 0,
      source: 'page',
      provider: provider.id,
      detectedAt: now,
    });
  }
  for (const spec of docSpecs({ url: state.pageUrl })) {
    // Solo los que salen de la dirección sin más (documentos de Google). Un PDF abierto en la
    // pestaña llega por la red, con su tipo de verdad: una página puede acabar en `.pdf`.
    if (spec.group) wanted.push(docCandidate(spec, 0, 'page', now));
  }

  const fromPage = (c: Candidate): boolean => c.source === 'page';
  const ids = new Set(wanted.map((c) => c.id));
  const present = new Set(state.candidates.filter(fromPage).map((c) => c.id));
  const stale = state.candidates.some((c) => fromPage(c) && !ids.has(c.id));
  const missing = wanted.filter((c) => !present.has(c.id));
  if (!stale && missing.length === 0) return state;
  return { ...state, candidates: [...state.candidates.filter((c) => !fromPage(c) || ids.has(c.id)), ...missing] };
}

/** Monta el candidato de un documento a partir de lo que se sabe de él. */
export function docCandidate(
  spec: { url: string; format: Candidate['format']; label?: string; group?: string },
  frameId: number,
  source: Candidate['source'],
  now: number,
  extra: Partial<Pick<Candidate, 'headers' | 'contentType' | 'size'>> = {},
): Candidate {
  return {
    id: candidateId('doc', spec.url),
    kind: 'doc',
    url: spec.url,
    frameId,
    source,
    format: spec.format,
    ...(spec.label ? { label: spec.label } : {}),
    ...(spec.group ? { group: spec.group } : {}),
    ...extra,
    detectedAt: now,
  };
}

/**
 * La pestaña cambió de dirección: la lista empieza de cero. Se conserva una
 * sola cosa: el documento que resulta ser la página nueva (un PDF abierto en la
 * pestaña), porque su respuesta llega antes que el aviso del cambio de dirección.
 */
export function resetTab(state: TabState, url: string, now: number): TabState {
  const carried = state.candidates.filter(
    (c) => isDoc(c) && c.source === 'network' && c.frameId === 0 && samePage(c.url, url),
  );
  return withPageCandidate({ ...emptyTab(url), candidates: carried }, now);
}

/**
 * Vídeos en el orden en que se enseñan: la página, incrustados, streams,
 * archivos. En una plataforma conocida lo visto en la red se esconde: son
 * trozos sueltos que no se pueden descargar por separado. Los documentos van
 * aparte (`visibleDocs`): tienen su propia lista y el gesto no los toca.
 */
export function visibleCandidates(state: TabState): Candidate[] {
  const onPlatform = state.candidates.some((c) => c.kind === 'page');
  return state.candidates
    .filter((c) => !isDoc(c) && !(onPlatform && c.source === 'network'))
    .sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.detectedAt - b.detectedAt);
}

/** Un documento, con las formas en que se puede guardar (casi siempre una sola). */
export interface DocEntry {
  /** Clave estable de la fila. */
  key: string;
  /** Primero la forma preferida. */
  options: Candidate[];
}

/**
 * Presentaciones y documentos de la pestaña. Primero el que se está viendo
 * (visto en la red, o la propia página) y luego los enlaces, en el orden en que
 * aparecen. Un mismo documento en varios formatos es una sola entrada.
 */
export function visibleDocs(state: TabState): DocEntry[] {
  const docs = state.candidates
    .filter(isDoc)
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => Number(a.candidate.source === 'dom') - Number(b.candidate.source === 'dom') || a.index - b.index);
  const entries = new Map<string, DocEntry>();
  for (const { candidate } of docs) {
    const key = candidate.group ?? candidate.id;
    const entry = entries.get(key);
    if (entry) entry.options.push(candidate);
    else entries.set(key, { key, options: [candidate] });
  }
  return [...entries.values()];
}

/**
 * Manifiestos que aún no se han intentado leer. Solo los vistos en la red: esos
 * los pidió el navegador de verdad. Una URL que la página solo declara en el DOM
 * (un `<video src>`) puede ser cualquier cosa, y releerla por nuestra cuenta le
 * daría a la página una forma de hacernos pedir lo que quiera.
 */
export function pendingInspection(state: TabState): Candidate[] {
  return state.candidates.filter(
    (c) =>
      (c.kind === 'hls' || c.kind === 'dash') && c.source === 'network' && !c.manifest && !c.inspectError,
  );
}

/** DRM que afecta a este candidato en concreto. */
export function candidateDrm(candidate: Candidate): DrmSystem[] {
  if (candidate.manifest && candidate.manifest.drm.length > 0) return candidate.manifest.drm;
  if (providerById(candidate.provider)?.drmOnly) return ['unknown'];
  return [];
}

/** Todo el DRM visto en la pestaña: reproducción y manifiestos. */
export function tabDrm(state: TabState): DrmSystem[] {
  return state.candidates.reduce((acc, c) => mergeDrm(acc, candidateDrm(c)), state.drmSignals);
}
