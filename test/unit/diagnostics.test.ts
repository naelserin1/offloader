import { describe, expect, it } from 'vitest';
import { candidateId } from '../../lib/detect/classify';
import { addCandidate, addDrmSignals, applyManifest, emptyTab, setFrame } from '../../lib/detect/state';
import { buildDiagnostic, redactUrl } from '../../lib/diagnostics';
import { formatSize, qualityLabel, shortName } from '../../lib/format';

describe('redactUrl', () => {
  it('quita query y fragmento', () => {
    expect(redactUrl('https://cdn.test/v/master.m3u8?token=SECRETO&exp=1#x')).toBe('https://cdn.test/v/master.m3u8?…');
  });

  it('oculta tramos que parecen identificadores y conserva la extensión', () => {
    expect(redactUrl('https://vz-1.b-cdn.net/3f2a9c1e-77aa-4b1e-9d10-aabbccddeeff/playlist.m3u8')).toBe(
      'https://vz-1.b-cdn.net/<oculto>/playlist.m3u8',
    );
    expect(redactUrl('https://cdn.test/v/9f8e7d6c5b4a39281706.mp4')).toBe('https://cdn.test/v/<oculto>.mp4');
  });

  it('deja en paz los tramos normales', () => {
    expect(redactUrl('https://site.test/cursos/introduccion-al-hacking/clase-3')).toBe(
      'https://site.test/cursos/introduccion-al-hacking/clase-3',
    );
  });

  it('no revienta con basura', () => {
    expect(redactUrl('')).toBe('<url no válida>');
  });
});

describe('formato', () => {
  it('formatSize', () => {
    expect(formatSize(500)).toBe('1 KB');
    expect(formatSize(300 * 1024)).toBe('300 KB');
    expect(formatSize(35.5 * 1024 * 1024)).toBe('35,5 MB');
    expect(formatSize(2.25 * 1024 * 1024 * 1024)).toBe('2,25 GB');
  });

  it('qualityLabel', () => {
    expect(qualityLabel([{ height: 1080 }, { height: 720 }, { height: 720 }])).toBe('1080p · 720p');
    expect(qualityLabel([{ bandwidth: 800000 }])).toBe('800 kbps');
    expect(qualityLabel([])).toBe('');
  });

  it('shortName', () => {
    expect(shortName('https://cdn.test/v/Clase%201.mp4?x=1')).toBe('Clase 1.mp4');
    expect(shortName('https://cdn.test/')).toBe('cdn.test');
  });
});

describe('buildDiagnostic', () => {
  it('resume la pestaña sin filtrar tokens', () => {
    const url = 'https://cdn.test/3f2a9c1e77aa4b1e9d10/master.m3u8?token=SECRETO';
    let s = emptyTab('https://academia.test/curso/clase-1?session=PRIVADO');
    s = addCandidate(s, {
      id: candidateId('hls', url),
      kind: 'hls',
      url,
      frameId: 4,
      source: 'network',
      headers: { referer: 'https://player.test/embed/abc?sig=PRIVADO' },
      detectedAt: 1,
    });
    s = applyManifest(s, candidateId('hls', url), {
      playlistType: 'master',
      variants: [{ height: 1080 }, { height: 720 }],
      children: [],
      drm: [],
      encryption: 'aes-128',
    });
    s = setFrame(s, 4, { videoCount: 1, mseCount: 1, emeCount: 0 }, []);
    s = addDrmSignals(s, []);

    const text = buildDiagnostic(s, {
      version: '0.1.0',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36',
    });

    expect(text).not.toContain('SECRETO');
    expect(text).not.toContain('PRIVADO');
    expect(text).toContain('Offloader 0.1.0 · Chrome/158.0.0.0');
    expect(text).toContain('Página: https://academia.test/curso/clase-1?…');
    expect(text).toContain('DRM: no detectado');
    expect(text).toContain('Etiquetas <video>: 1 (por MSE: 1, con EME: 0) en 1 frame(s)');
    expect(text).toContain('1. HLS [hls] https://cdn.test/<oculto>/master.m3u8?…');
    expect(text).toContain('iframe 4 · visto en red · referer https://player.test/embed/abc?…');
    expect(text).toContain('lista maestra · calidades: 1080p, 720p · cifrado: aes-128');
  });

  it('dice qué DRM se vio y dónde', () => {
    const s = addDrmSignals(emptyTab('https://academia.test/'), ['widevine']);
    const text = buildDiagnostic(s, { version: '0.1.0', userAgent: 'x' });
    expect(text).toContain('DRM: Widevine (visto en la reproducción)');
    expect(text).toContain('navegador desconocido');
  });
});
