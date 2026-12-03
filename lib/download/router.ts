import { pathKey } from '../detect/classify';
import { candidateDrm, visibleCandidates } from '../detect/state';
import type { Candidate, TabState } from '../types';

/**
 * Qué vídeo baja el gesto Alt + doble clic. El usuario señaló un vídeo en un
 * frame; aquí se decide a cuál de los candidatos conocidos corresponde. Nunca
 * se descarga una URL que venga del gesto: solo candidatos que ya estaban.
 */
export type QuickPick =
  | { kind: 'one'; candidate: Candidate }
  /** Hay varios y no se puede saber cuál: que elija en el popup. */
  | { kind: 'ambiguous'; count: number }
  | { kind: 'drm' }
  | { kind: 'none' };

export interface GestureContext {
  frameId: number;
  /** Dirección del documento del frame donde fue el gesto. */
  frameUrl?: string;
  /** `src` http(s) del vídeo señalado, si lo tiene. */
  src?: string;
  /** El vídeo señalado usa EME (DRM). */
  eme?: boolean;
}

const one = (candidate: Candidate): QuickPick => ({ kind: 'one', candidate });
const isStream = (c: Candidate): boolean => c.kind === 'hls' || c.kind === 'dash';

export function pickQuick(state: TabState, where: GestureContext): QuickPick {
  // El propio vídeo dice que va protegido: no se busca otra cosa que bajar en su lugar.
  if (where.eme) return { kind: 'drm' };

  const visible = visibleCandidates(state);
  const usable = visible.filter((c) => candidateDrm(c).length === 0);

  // 1. El vídeo dice de dónde tira, y lo conocemos.
  if (where.src) {
    const key = pathKey(where.src);
    const exact = usable.find((c) => c.kind !== 'page' && c.kind !== 'embed' && pathKey(c.url) === key);
    if (exact) return one(exact);
  }

  // 2. Plataforma conocida: el vídeo es la página.
  const page = usable.find((c) => c.kind === 'page');
  if (page && where.frameId === 0) return one(page);

  // 3. El gesto fue dentro de un reproductor incrustado que el frame de fuera declaró.
  if (where.frameId !== 0 && where.frameUrl) {
    const key = pathKey(where.frameUrl);
    const embed = usable.find((c) => c.kind === 'embed' && pathKey(c.url) === key);
    if (embed) return one(embed);
  }

  // 4. Lo visto en ese mismo frame. Un stream gana a un archivo suelto.
  const here = usable.filter((c) => c.frameId === where.frameId && c.kind !== 'page' && c.kind !== 'embed');
  const streams = here.filter(isStream);
  if (streams.length === 1) return one(streams[0]!);
  if (streams.length > 1) return { kind: 'ambiguous', count: streams.length };
  if (here.length === 1) return one(here[0]!);
  if (here.length > 1) return { kind: 'ambiguous', count: here.length };

  // 5. Nada en ese frame: si en toda la pestaña solo hay una cosa, es esa.
  const anywhere = usable.filter((c) => c.kind !== 'page');
  if (anywhere.length === 1) return one(anywhere[0]!);
  if (anywhere.length > 1) return { kind: 'ambiguous', count: anywhere.length };

  // 6. Nada que bajar. Si es por DRM, se dice.
  if (state.drmSignals.length > 0 || visible.some((c) => candidateDrm(c).length > 0)) return { kind: 'drm' };
  return { kind: 'none' };
}
