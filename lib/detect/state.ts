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
import { mergeDrm } from './drm';
import { providerById } from './embeds';
import { matchPage } from './pages';

/**
 * Transformaciones puras del estado de una pestaña. Quien las persiste es
 * `store.ts`; aquí no se toca ninguna API del navegador.
 */

/** Tope de candidatos por pestaña, para que una página ruidosa no llene el almacenamiento. */
export const MAX_CANDIDATES = 40;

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
    const addsNothing =
      !networkWins &&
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
      manifest: existing.manifest,
      inspectError: existing.inspectError,
      detectedAt: existing.detectedAt,
    };
    return { ...state, candidates: state.candidates.map((c) => (c.id === candidate.id ? merged : c)) };
  }

  // Lista hija de un maestro que ya conocemos: no es un vídeo aparte.
  if (candidate.kind === 'hls' && childKeys(state).has(pathKey(candidate.url))) return state;
  if (state.candidates.length >= MAX_CANDIDATES) return state;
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

const ORDER: Record<CandidateKind, number> = { page: 0, embed: 1, hls: 2, dash: 2, direct: 3 };

/**
 * Si la página es de una plataforma que yt-dlp sabe leer (YouTube, Vimeo…), la
 * propia página pasa a ser un candidato. No depende de nada que diga la página:
 * sale de la URL de la pestaña.
 */
export function withPageCandidate(state: TabState, now: number): TabState {
  const provider = matchPage(state.pageUrl);
  const id = provider ? candidateId('page', state.pageUrl) : null;
  const stale = state.candidates.filter((c) => c.kind === 'page' && c.id !== id);
  const present = id !== null && state.candidates.some((c) => c.id === id);
  if (stale.length === 0 && (id === null || present)) return state;

  const candidates = state.candidates.filter((c) => c.kind !== 'page' || c.id === id);
  if (provider && id && !present) {
    candidates.push({
      id,
      kind: 'page',
      url: state.pageUrl,
      frameId: 0,
      source: 'page',
      provider: provider.id,
      detectedAt: now,
    });
  }
  return { ...state, candidates };
}

/**
 * Candidatos en el orden en que se enseñan: la página, incrustados, streams,
 * archivos. En una plataforma conocida lo visto en la red se esconde: son
 * trozos sueltos que no se pueden descargar por separado.
 */
export function visibleCandidates(state: TabState): Candidate[] {
  const onPlatform = state.candidates.some((c) => c.kind === 'page');
  return state.candidates
    .filter((c) => !(onPlatform && c.source === 'network'))
    .sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.detectedAt - b.detectedAt);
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
