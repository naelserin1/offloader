import { describe, expect, it } from 'vitest';
import { MAX_SEEN, addSeen, emptyTab, setFrame } from '../../lib/detect/state';
import { buildDiagnostic } from '../../lib/diagnostics';
import { emptyHint } from '../../lib/hints';
import type { FrameReport, PageReport, SeenRequest } from '../../lib/types';

const frame = (extra: Partial<FrameReport> = {}): FrameReport => ({
  host: 'academia.test',
  top: true,
  contentScript: true,
  videos: [],
  iframeHosts: [],
  title: { h1: '', og: '', doc: '' },
  ...extra,
});
const video = { source: 'blob', eme: false, width: 1280, height: 720, duration: 754, inShadow: false } as const;
const seen = (host: string, count: number, extra: Partial<SeenRequest> = {}): SeenRequest => ({
  host,
  type: 'xmlhttprequest',
  contentType: 'application/octet-stream',
  ext: '',
  count,
  ...extra,
});

describe('emptyHint', () => {
  it('sin permiso, lo primero es pedirlo', () => {
    const page: PageReport = { hasPermission: false, frames: [], error: 'Missing host permission' };
    expect(emptyHint(emptyTab(), page).kind).toBe('permission');
  });

  it('página que no se deja leer', () => {
    const page: PageReport = { hasPermission: true, frames: [], error: 'Cannot access a chrome:// URL' };
    expect(emptyHint(emptyTab(), page).kind).toBe('unreadable');
  });

  it('hay un vídeo pero no se vio de dónde carga: recargar', () => {
    const page: PageReport = { hasPermission: true, frames: [frame({ videos: [video] })] };
    const hint = emptyHint(emptyTab(), page);
    expect(hint.kind).toBe('reload');
    expect(hint.text).toContain('Recarga la página');
  });

  it('también vale lo que declaró el content script, aunque la inspección no haya terminado', () => {
    const state = setFrame(emptyTab(), 0, { videoCount: 1, mseCount: 1, emeCount: 0 }, []);
    expect(emptyHint(state, undefined).kind).toBe('reload');
  });

  it('sin vídeos a la vista: darle a reproducir', () => {
    const page: PageReport = { hasPermission: true, frames: [frame()] };
    expect(emptyHint(emptyTab(), page).kind).toBe('play');
    expect(emptyHint(emptyTab(), undefined).kind).toBe('play');
  });
});

describe('addSeen', () => {
  it('suma los grupos iguales y ordena por frecuencia', () => {
    let s = addSeen(emptyTab(), [seen('cdn.test', 3), seen('api.test', 1, { contentType: 'application/json' })]);
    s = addSeen(s, [seen('cdn.test', 4), seen('otro.test', 10)]);
    expect(s.seen.map((r) => [r.host, r.count])).toEqual([
      ['otro.test', 10],
      ['cdn.test', 7],
      ['api.test', 1],
    ]);
    expect(s.seenTotal).toBe(18);
  });

  it('distingue por tipo, content-type y extensión', () => {
    const s = addSeen(emptyTab(), [seen('cdn.test', 1), seen('cdn.test', 1, { ext: 'ts' }), seen('cdn.test', 1, { type: 'media' })]);
    expect(s.seen).toHaveLength(3);
  });

  it('guarda solo los grupos más frecuentes pero cuenta el total', () => {
    const many = Array.from({ length: MAX_SEEN + 20 }, (_, i) => seen(`h${i}.test`, i + 1));
    const s = addSeen(emptyTab(), many);
    expect(s.seen).toHaveLength(MAX_SEEN);
    expect(s.seen[0]!.count).toBe(MAX_SEEN + 20);
    expect(s.seenTotal).toBe(many.reduce((n, r) => n + r.count, 0));
  });

  it('sin peticiones nuevas no cambia nada', () => {
    const s = emptyTab();
    expect(addSeen(s, [])).toBe(s);
  });
});

describe('buildDiagnostic con inspección y recuento', () => {
  const meta = { version: '0.1.0', userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0' };

  it('describe frames, vídeos y peticiones sin rutas', () => {
    const state = addSeen(emptyTab('https://academia.test/curso/clase-1'), [
      seen('cdn.video.test', 240),
      seen('api.academia.test', 6, { contentType: 'application/json', ext: 'json' }),
    ]);
    const page: PageReport = {
      hasPermission: true,
      frames: [
        frame({ iframeHosts: ['player.video.test'] }),
        frame({ host: 'player.video.test', top: false, contentScript: false, videos: [{ ...video, eme: true, inShadow: true }] }),
      ],
    };
    const text = buildDiagnostic(state, meta, page);

    expect(text).toContain('Offloader 0.1.0 · Firefox/161.0');
    expect(text).toContain('Permiso para todos los sitios: sí');
    expect(text).toContain('Frames inspeccionados: 2');
    expect(text).toContain('- principal · academia.test · content script sí · <video>: 0 · iframes: player.video.test');
    expect(text).toContain('- iframe · player.video.test · content script NO · <video>: 1 (blob EME 1280x720 13 min shadow DOM)');
    expect(text).toContain('Peticiones vistas: 246');
    expect(text).toContain('  240 × xmlhttprequest · cdn.video.test · application/octet-stream · sin extensión');
    expect(text).toContain('  6 × xmlhttprequest · api.academia.test · application/json · .json');
  });

  it('dice cuándo falta el permiso o no se pudo inspeccionar', () => {
    const text = buildDiagnostic(emptyTab('https://academia.test/'), meta, {
      hasPermission: false,
      frames: [],
      error: 'Missing host permission for the tab',
    });
    expect(text).toContain('Permiso para todos los sitios: NO');
    expect(text).toContain('Inspección de la página: no se pudo (Missing host permission for the tab)');
    expect(text).toContain('Peticiones vistas: 0');
  });
});
