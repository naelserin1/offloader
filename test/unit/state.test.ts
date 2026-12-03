import { describe, expect, it } from 'vitest';
import { candidateId } from '../../lib/detect/classify';
import { matchEmbed } from '../../lib/detect/embeds';
import {
  MAX_CANDIDATES,
  addCandidate,
  addDrmSignals,
  applyInspectError,
  applyManifest,
  candidateDrm,
  emptyTab,
  pendingInspection,
  samePage,
  setFrame,
  tabDrm,
  visibleCandidates,
} from '../../lib/detect/state';
import type { Candidate, CandidateKind, ManifestInfo } from '../../lib/types';

function cand(kind: CandidateKind, url: string, extra: Partial<Candidate> = {}): Candidate {
  return { id: candidateId(kind, url), kind, url, frameId: 0, source: 'network', detectedAt: 1, ...extra };
}

const MASTER_INFO: ManifestInfo = {
  playlistType: 'master',
  variants: [{ height: 720 }, { height: 360 }],
  children: ['https://cdn.test/v/720.m3u8', 'https://cdn.test/v/360.m3u8'],
  drm: [],
};

describe('addCandidate', () => {
  it('no duplica el mismo candidato y completa lo que faltaba', () => {
    let s = addCandidate(emptyTab(), cand('direct', 'https://cdn.test/a.mp4'));
    s = addCandidate(s, cand('direct', 'https://cdn.test/a.mp4', { size: 999, detectedAt: 5 }));
    expect(s.candidates).toHaveLength(1);
    expect(s.candidates[0]!.size).toBe(999);
    expect(s.candidates[0]!.detectedAt).toBe(1);
  });

  it('lo visto por red sustituye a lo visto en el DOM', () => {
    let s = addCandidate(emptyTab(), cand('direct', 'https://cdn.test/a.mp4', { source: 'dom', frameId: 0 }));
    s = addCandidate(
      s,
      cand('direct', 'https://cdn.test/a.mp4', { headers: { referer: 'https://site.test/' }, size: 10 }),
    );
    expect(s.candidates[0]!.source).toBe('network');
    expect(s.candidates[0]!.headers?.referer).toBe('https://site.test/');
  });

  it('respeta el tope de candidatos', () => {
    let s = emptyTab();
    for (let i = 0; i < MAX_CANDIDATES + 10; i++) s = addCandidate(s, cand('direct', `https://cdn.test/${i}.mp4`));
    expect(s.candidates).toHaveLength(MAX_CANDIDATES);
  });
});

describe('applyManifest', () => {
  it('un maestro absorbe sus listas hijas, lleguen antes o después', () => {
    let s = addCandidate(emptyTab(), cand('hls', 'https://cdn.test/v/720.m3u8?t=1'));
    s = addCandidate(s, cand('hls', 'https://cdn.test/v/master.m3u8?t=1'));
    s = applyManifest(s, candidateId('hls', 'https://cdn.test/v/master.m3u8?t=1'), MASTER_INFO);
    expect(s.candidates.map((c) => c.url)).toEqual(['https://cdn.test/v/master.m3u8?t=1']);

    s = addCandidate(s, cand('hls', 'https://cdn.test/v/360.m3u8?t=2'));
    expect(s.candidates).toHaveLength(1);
    expect(s.candidates[0]!.manifest?.variants).toHaveLength(2);
  });

  it('descarta el candidato si el contenido no era un manifiesto', () => {
    let s = addCandidate(emptyTab(), cand('hls', 'https://cdn.test/v/x.m3u8'));
    s = applyManifest(s, candidateId('hls', 'https://cdn.test/v/x.m3u8'), null);
    expect(s.candidates).toEqual([]);
  });

  it('pendingInspection deja de listar lo ya leído o fallado', () => {
    let s = addCandidate(emptyTab(), cand('hls', 'https://cdn.test/a.m3u8'));
    s = addCandidate(s, cand('dash', 'https://cdn.test/b.mpd'));
    s = addCandidate(s, cand('direct', 'https://cdn.test/c.mp4'));
    expect(pendingInspection(s).map((c) => c.kind)).toEqual(['hls', 'dash']);
    s = applyManifest(s, candidateId('hls', 'https://cdn.test/a.m3u8'), { ...MASTER_INFO, children: [] });
    s = applyInspectError(s, candidateId('dash', 'https://cdn.test/b.mpd'), 'HTTP 403');
    expect(pendingInspection(s)).toEqual([]);
    expect(s.candidates.find((c) => c.kind === 'dash')!.inspectError).toBe('HTTP 403');
  });
});

describe('setFrame', () => {
  const scan = { videoCount: 1, mseCount: 0, emeCount: 0 };
  const embed = (url: string, frameId = 0) =>
    cand('embed', url, { source: 'dom', frameId, provider: matchEmbed(url)?.id });

  it('sustituye lo declarado por ese frame y no toca lo demás', () => {
    let s = addCandidate(emptyTab(), cand('hls', 'https://cdn.test/a.m3u8', { frameId: 3 }));
    s = setFrame(s, 0, scan, [embed('https://player.vimeo.com/video/111')]);
    s = setFrame(s, 5, scan, [embed('https://player.vimeo.com/video/999', 5)]);
    s = setFrame(s, 0, { ...scan, videoCount: 2 }, [embed('https://player.vimeo.com/video/222')]);

    expect(s.candidates.map((c) => c.url).sort()).toEqual([
      'https://cdn.test/a.m3u8',
      'https://player.vimeo.com/video/222',
      'https://player.vimeo.com/video/999',
    ]);
    expect(s.frames['0']!.videoCount).toBe(2);
    expect(Object.keys(s.frames).sort()).toEqual(['0', '5']);
  });

  it('conserva lo ya leído de un manifiesto visto solo en el DOM', () => {
    const dom = cand('hls', 'https://cdn.test/a.m3u8', { source: 'dom' });
    let s = setFrame(emptyTab(), 0, scan, [dom]);
    s = applyManifest(s, dom.id, { ...MASTER_INFO, children: [] });
    s = setFrame(s, 0, scan, [{ ...dom, detectedAt: 99 }]);
    expect(s.candidates[0]!.manifest?.variants).toHaveLength(2);
    expect(s.candidates[0]!.detectedAt).toBe(1);
  });
});

describe('DRM y orden', () => {
  it('tabDrm une señales de reproducción y de manifiestos', () => {
    let s = addCandidate(emptyTab(), cand('dash', 'https://cdn.test/b.mpd'));
    s = applyManifest(s, candidateId('dash', 'https://cdn.test/b.mpd'), {
      variants: [],
      children: [],
      drm: ['playready'],
    });
    s = addDrmSignals(s, ['unknown']);
    s = addDrmSignals(s, ['widevine']);
    expect(s.drmSignals).toEqual(['widevine']);
    expect(tabDrm(s).sort()).toEqual(['playready', 'widevine']);
  });

  it('un proveedor que solo sirve con DRM marca el candidato', () => {
    const c = cand('embed', 'https://player.vdocipher.com/v2/?otp=x', { provider: 'vdocipher' });
    expect(candidateDrm(c)).toEqual(['unknown']);
    expect(candidateDrm(cand('embed', 'https://player.vimeo.com/video/1', { provider: 'vimeo' }))).toEqual([]);
  });

  it('visibleCandidates: incrustados, luego streams, luego archivos', () => {
    let s = addCandidate(emptyTab(), cand('direct', 'https://cdn.test/c.mp4', { detectedAt: 1 }));
    s = addCandidate(s, cand('dash', 'https://cdn.test/b.mpd', { detectedAt: 3 }));
    s = addCandidate(s, cand('hls', 'https://cdn.test/a.m3u8', { detectedAt: 2 }));
    s = addCandidate(s, cand('embed', 'https://player.vimeo.com/video/1', { detectedAt: 4 }));
    expect(visibleCandidates(s).map((c) => c.kind)).toEqual(['embed', 'hls', 'dash', 'direct']);
  });

  it('samePage ignora el fragmento', () => {
    expect(samePage('https://a.test/x?l=1#t=30', 'https://a.test/x?l=1')).toBe(true);
    expect(samePage('https://a.test/x?l=1', 'https://a.test/x?l=2')).toBe(false);
  });
});

describe('matchEmbed', () => {
  it('reconoce reproductores conocidos', () => {
    const id = (url: string) => matchEmbed(url)?.id ?? null;
    expect(id('https://player.vimeo.com/video/123456789?h=abc')).toBe('vimeo');
    expect(id('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('youtube');
    expect(id('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')).toBe('youtube');
    expect(id('https://iframe.mediadelivery.net/embed/12345/aaaa-bbbb')).toBe('bunny');
    expect(id('https://fast.wistia.net/embed/iframe/abc123')).toBe('wistia');
    expect(id('https://www.loom.com/embed/abcdef')).toBe('loom');
    expect(id('https://drive.google.com/file/d/1AbC_d-9/preview')).toBe('gdrive');
    expect(id('https://player.vdocipher.com/v2/?otp=1')).toBe('vdocipher');
  });

  it('no confunde páginas normales con reproductores', () => {
    expect(matchEmbed('https://vimeo.com/123456789')).toBeNull();
    expect(matchEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(matchEmbed('https://example.com/embed/1')).toBeNull();
    expect(matchEmbed('about:blank')).toBeNull();
  });
});
