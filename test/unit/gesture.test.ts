import { describe, expect, it } from 'vitest';
import { candidateId } from '../../lib/detect/classify';
import { addCandidate, addDrmSignals, applyManifest, emptyTab, withPageCandidate } from '../../lib/detect/state';
import { pickQuick } from '../../lib/download/router';
import { toastForJob, toastForPick } from '../../lib/ui/toast-state';
import type { Candidate, CandidateKind, DownloadJob, TabState } from '../../lib/types';

function cand(kind: CandidateKind, url: string, extra: Partial<Candidate> = {}): Candidate {
  return { id: candidateId(kind, url), kind, url, frameId: 0, source: 'network', detectedAt: 1, ...extra };
}
const withAll = (pageUrl: string, ...candidates: Candidate[]): TabState =>
  candidates.reduce((state, c) => addCandidate(state, c), emptyTab(pageUrl));
const picked = (state: TabState, where: Parameters<typeof pickQuick>[1]) => {
  const pick = pickQuick(state, where);
  return pick.kind === 'one' ? pick.candidate.url : pick.kind;
};

const COURSE = 'https://academia.test/curso/1';

describe('pickQuick: qué baja el gesto', () => {
  it('el único stream del frame donde fue el gesto', () => {
    const state = withAll(COURSE, cand('hls', 'https://academia.test/api/1/manifest'));
    expect(picked(state, { frameId: 0 })).toBe('https://academia.test/api/1/manifest');
  });

  it('si el vídeo dice de dónde tira, ese, aunque haya más cosas', () => {
    const state = withAll(
      COURSE,
      cand('hls', 'https://cdn.test/otro/master.m3u8'),
      cand('hls', 'https://cdn.test/mas/master.m3u8'),
      cand('direct', 'https://cdn.test/clase.mp4?token=1'),
    );
    expect(picked(state, { frameId: 0, src: 'https://cdn.test/clase.mp4?token=2#t=30' })).toBe('https://cdn.test/clase.mp4?token=1');
  });

  it('un stream gana a un archivo suelto del mismo frame', () => {
    const state = withAll(COURSE, cand('direct', 'https://cdn.test/intro.mp4'), cand('dash', 'https://cdn.test/v/manifest.mpd'));
    expect(picked(state, { frameId: 0 })).toBe('https://cdn.test/v/manifest.mpd');
  });

  it('con varios streams en el frame no adivina', () => {
    const state = withAll(COURSE, cand('hls', 'https://cdn.test/a.m3u8'), cand('hls', 'https://cdn.test/b.m3u8'));
    expect(pickQuick(state, { frameId: 0 })).toEqual({ kind: 'ambiguous', count: 2 });
  });

  it('mira primero el frame del gesto, no toda la pestaña', () => {
    const state = withAll(
      COURSE,
      cand('hls', 'https://cdn.test/principal.m3u8', { frameId: 0 }),
      cand('dash', 'https://player.test/iframe.mpd', { frameId: 7 }),
    );
    expect(picked(state, { frameId: 7 })).toBe('https://player.test/iframe.mpd');
    expect(picked(state, { frameId: 0 })).toBe('https://cdn.test/principal.m3u8');
  });

  it('si en ese frame no hay nada y en la pestaña solo hay uno, es ese', () => {
    const state = withAll(COURSE, cand('hls', 'https://cdn.test/a.m3u8', { frameId: 0 }));
    expect(picked(state, { frameId: 9 })).toBe('https://cdn.test/a.m3u8');
  });

  it('en una plataforma conocida, la página', () => {
    const youtube = 'https://www.youtube.com/watch?v=abcdefghijk';
    let state = withAll(youtube, cand('direct', 'https://rr1.cdn.test/videoplayback?range=0-1'));
    state = withPageCandidate(state, 5);
    expect(picked(state, { frameId: 0 })).toBe(youtube);
  });

  it('dentro de un reproductor incrustado, ese reproductor', () => {
    const embedUrl = 'https://player.vimeo.com/video/123?h=abc';
    const state = withAll(
      COURSE,
      cand('embed', embedUrl, { source: 'dom', provider: 'vimeo' }),
      cand('hls', 'https://cdn.vimeo.test/x/master.m3u8', { frameId: 4 }),
    );
    expect(picked(state, { frameId: 4, frameUrl: 'https://player.vimeo.com/video/123?h=abc&autoplay=1' })).toBe(embedUrl);
  });

  it('no baja nunca una URL que solo venga del gesto', () => {
    const state = withAll(COURSE, cand('hls', 'https://cdn.test/a.m3u8'), cand('hls', 'https://cdn.test/b.m3u8'));
    expect(pickQuick(state, { frameId: 0, src: 'https://banco.example/exportar.mp4' })).toEqual({ kind: 'ambiguous', count: 2 });
    expect(pickQuick(emptyTab(COURSE), { frameId: 0, src: 'https://banco.example/exportar.mp4' })).toEqual({ kind: 'none' });
  });

  it('un vídeo con DRM no se sustituye por otra cosa de la página', () => {
    const state = withAll(COURSE, cand('direct', 'https://cdn.test/trailer.mp4'));
    expect(pickQuick(state, { frameId: 0, eme: true })).toEqual({ kind: 'drm' });
  });

  it('si lo único que hay lleva DRM, lo dice', () => {
    let state = withAll(COURSE, cand('dash', 'https://cdn.test/p.mpd'));
    state = applyManifest(state, candidateId('dash', 'https://cdn.test/p.mpd'), { variants: [], children: [], drm: ['widevine'] });
    expect(pickQuick(state, { frameId: 0 })).toEqual({ kind: 'drm' });
    expect(pickQuick(addDrmSignals(emptyTab(COURSE), ['widevine']), { frameId: 0 })).toEqual({ kind: 'drm' });
  });

  it('sin nada visto, nada', () => {
    expect(pickQuick(emptyTab(COURSE), { frameId: 0 })).toEqual({ kind: 'none' });
  });
});

describe('avisos de la página', () => {
  const job = (extra: Partial<DownloadJob>): DownloadJob => ({
    id: 'j1',
    tabId: 1,
    name: 'Clase 3',
    kind: 'hls',
    status: 'starting',
    startedAt: 1,
    ...extra,
  });

  it('sigue a la descarga paso a paso', () => {
    expect(toastForJob(job({}))).toMatchObject({ id: 'j1', jobId: 'j1', title: 'Clase 3', state: 'starting' });
    expect(toastForJob(job({ status: 'downloading', percent: 42.7, speed: 3.2 * 1024 * 1024 }))).toMatchObject({
      state: 'downloading',
      percent: 42,
      text: 'Descargando · 42 % · 3,2 MB/s',
    });
    expect(toastForJob(job({ status: 'downloading' })).text).toBe('Descargando');
    expect(toastForJob(job({ status: 'processing' }))).toMatchObject({ state: 'processing', percent: 100 });
    expect(toastForJob(job({ status: 'cancelled' })).text).toBe('Descarga cancelada');
    expect(toastForJob(job({ status: 'error', error: 'HTTP 403' }))).toMatchObject({ state: 'error', text: 'HTTP 403' });
  });

  it('al terminar enseña el nombre del archivo, no la ruta de tu carpeta', () => {
    const toast = toastForJob(job({ status: 'done', path: '/home/alguien/Videos/Offloader/Clase 3.mp4' }));
    expect(toast).toMatchObject({ state: 'done', text: 'Guardado: Clase 3.mp4' });
    expect(JSON.stringify(toast)).not.toContain('/home/');
  });

  it('explica por qué el gesto no bajó nada', () => {
    expect(toastForPick({ kind: 'one', candidate: cand('hls', 'https://a.test/x.m3u8') }, 't')).toBeNull();
    expect(toastForPick({ kind: 'ambiguous', count: 3 }, 't')).toMatchObject({ state: 'info' });
    expect(toastForPick({ kind: 'ambiguous', count: 3 }, 't')!.text).toContain('3 vídeos');
    expect(toastForPick({ kind: 'drm' }, 't')).toMatchObject({ state: 'error' });
    expect(toastForPick({ kind: 'none' }, 't')!.text).toContain('Recarga la página');
  });
});
