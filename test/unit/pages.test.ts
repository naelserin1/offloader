import { describe, expect, it } from 'vitest';
import { candidateId } from '../../lib/detect/classify';
import { matchPage } from '../../lib/detect/pages';
import { addCandidate, emptyTab, setFrame, visibleCandidates, withPageCandidate } from '../../lib/detect/state';
import { defaultSession } from '../../lib/download/session';
import { kindLabel } from '../../lib/format';
import type { Candidate } from '../../lib/types';

describe('matchPage', () => {
  const id = (url: string) => matchPage(url)?.id ?? null;

  it('reconoce las páginas de vídeo de cada plataforma', () => {
    expect(id('https://www.youtube.com/watch?v=abcdefghijk')).toBe('youtube');
    expect(id('https://www.youtube.com/watch?list=PL123&v=abcdefghijk&t=30')).toBe('youtube');
    expect(id('https://m.youtube.com/watch?v=abcdefghijk')).toBe('youtube');
    expect(id('https://youtu.be/abcdefghijk')).toBe('youtube');
    expect(id('https://www.youtube.com/shorts/abcdefghijk')).toBe('youtube');
    expect(id('https://vimeo.com/123456789')).toBe('vimeo');
    expect(id('https://www.loom.com/share/0123456789abcdef')).toBe('loom');
    expect(id('https://empresa.zoom.us/rec/play/AbC-123_xyz')).toBe('zoom');
    expect(id('https://drive.google.com/file/d/1AbC_d-9/view')).toBe('gdrive');
    expect(id('https://x.com/alguien/status/1234567890')).toBe('x');
    expect(id('https://www.twitch.tv/videos/123456')).toBe('twitch');
    expect(id('https://www.tiktok.com/@alguien/video/7123456789')).toBe('tiktok');
  });

  it('no toma por vídeo una portada, un canal o una búsqueda', () => {
    for (const url of [
      'https://www.youtube.com/',
      'https://www.youtube.com/results?search_query=python',
      'https://www.youtube.com/@canal',
      'https://vimeo.com/',
      'https://vimeo.com/watch',
      'https://www.loom.com/looms/videos',
      'https://zoom.us/meeting/schedule',
      'https://drive.google.com/drive/my-drive',
      'https://x.com/alguien',
      'https://www.twitch.tv/directory',
      'https://academia.test/curso/redes/clase/12',
      'https://youtube.com.evil.test/watch?v=abcdefghijk',
      'about:blank',
    ]) {
      expect(id(url), url).toBeNull();
    }
  });
});

describe('la página como candidato', () => {
  const youtube = 'https://www.youtube.com/watch?v=abcdefghijk';
  const network = (url: string): Candidate => ({
    id: candidateId('direct', url),
    kind: 'direct',
    url,
    frameId: 0,
    source: 'network',
    detectedAt: 5,
  });

  it('aparece sola a partir de la URL de la pestaña', () => {
    const state = withPageCandidate(emptyTab(youtube), 10);
    expect(state.candidates).toEqual([
      { id: candidateId('page', youtube), kind: 'page', url: youtube, frameId: 0, source: 'page', provider: 'youtube', detectedAt: 10 },
    ]);
    expect(kindLabel(state.candidates[0]!)).toBe('YouTube');
  });

  it('no se duplica ni reescribe el estado si ya está', () => {
    const once = withPageCandidate(emptyTab(youtube), 10);
    expect(withPageCandidate(once, 99)).toBe(once);
  });

  it('en una página cualquiera no añade nada', () => {
    const state = emptyTab('https://academia.test/curso/redes/clase/12');
    expect(withPageCandidate(state, 10)).toBe(state);
  });

  it('esconde lo visto en la red: en una plataforma son trozos sueltos', () => {
    let state = addCandidate(emptyTab(youtube), network('https://rr1.cdn.test/videoplayback?range=0-1000'));
    state = addCandidate(state, network('https://rr1.cdn.test/videoplayback?range=1001-2000'));
    state = withPageCandidate(state, 10);
    expect(state.candidates).toHaveLength(3);
    expect(visibleCandidates(state).map((c) => c.kind)).toEqual(['page']);
  });

  it('pero deja los reproductores incrustados, que sí se pueden bajar', () => {
    const embed: Candidate = {
      id: candidateId('embed', 'https://player.vimeo.com/video/1'),
      kind: 'embed',
      url: 'https://player.vimeo.com/video/1',
      frameId: 0,
      source: 'dom',
      provider: 'vimeo',
      detectedAt: 20,
    };
    let state = withPageCandidate(emptyTab(youtube), 10);
    state = setFrame(state, 0, { videoCount: 0, mseCount: 0, emeCount: 0 }, [embed]);
    expect(visibleCandidates(state).map((c) => c.kind)).toEqual(['page', 'embed']);
  });

  it('un escaneo del DOM no se lleva por delante a la página', () => {
    let state = withPageCandidate(emptyTab(youtube), 10);
    state = setFrame(state, 0, { videoCount: 1, mseCount: 1, emeCount: 0 }, []);
    expect(state.candidates.map((c) => c.kind)).toEqual(['page']);
  });

  it('si la URL guardada cambia, el candidato viejo se va', () => {
    const before = withPageCandidate(emptyTab(youtube), 10);
    const moved = withPageCandidate({ ...before, pageUrl: 'https://www.youtube.com/watch?v=zyxwvutsrqp' }, 20);
    expect(moved.candidates.map((c) => c.url)).toEqual(['https://www.youtube.com/watch?v=zyxwvutsrqp']);
    const left = withPageCandidate({ ...before, pageUrl: 'https://www.youtube.com/' }, 30);
    expect(left.candidates).toEqual([]);
  });
});

describe('sesión por defecto', () => {
  it('lo que sale de la página que estás viendo va con tu sesión', () => {
    for (const kind of ['hls', 'dash', 'direct', 'embed'] as const) {
      expect(defaultSession({ kind, provider: undefined }), kind).toBe(true);
    }
  });

  it('en plataformas públicas, no: el vídeo baja igual y tu cuenta no se arriesga', () => {
    for (const provider of ['youtube', 'vimeo', 'x', 'tiktok', 'twitch']) {
      expect(defaultSession({ kind: 'page', provider }), provider).toBe(false);
    }
  });

  it('donde el vídeo suele ser privado, sí', () => {
    expect(defaultSession({ kind: 'page', provider: 'zoom' })).toBe(true);
    expect(defaultSession({ kind: 'page', provider: 'gdrive' })).toBe(true);
  });

  it('"probar con esta página" en un sitio desconocido va sin sesión', () => {
    expect(defaultSession({ kind: 'page', provider: undefined })).toBe(false);
  });
});
