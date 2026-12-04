import { describe, expect, it } from 'vitest';
import { OUTDATED_HINT, defaultHeight, helperOutdated, hostOptions, supports } from '../../lib/download/options';
import { baseName } from '../../lib/format';
import { cryptoHint, gestureKey, helperMissingHint, installerName, jsRuntimeHint, osFromPlatform } from '../../lib/hints';
import { securityPosture } from '../../lib/security/posture';
import { DEFAULT_SETTINGS, normalizeSettings, parseLanguages } from '../../lib/settings';
import { processingText, toastForJob } from '../../lib/ui/toast-state';
import type { DownloadJob, HelperStatus } from '../../lib/types';

const current: HelperStatus = {
  available: true,
  version: '0.2.0',
  platform: 'linux',
  features: ['audio', 'container', 'subtitles'],
  ytDlp: '2026.11.23',
  ffmpeg: true,
  crypto: true,
  sandbox: true,
  cookiesInMemory: true,
  outDir: '/home/ana/Videos/Offloader',
};
/** El ayudante de la 0.1.0: responde, pero no anuncia nada. */
const old: HelperStatus = { available: true, version: '0.1.0', ytDlp: '2026.11.23', ffmpeg: true, crypto: true, sandbox: true };

describe('ajustes', () => {
  it('lo que falta o está roto vuelve a su valor por defecto', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ enabled: false })).toEqual({ ...DEFAULT_SETTINGS, enabled: false });
    expect(
      normalizeSettings({ maxHeight: 999, mode: 'todo', audioFormat: 'flac', container: 'avi', gesture: 'sí', subtitles: 5 }),
    ).toEqual(DEFAULT_SETTINGS);
  });

  it('conserva lo válido', () => {
    const stored = { enabled: true, gesture: false, maxHeight: 720, mode: 'audio', audioFormat: 'opus', container: 'mkv', subtitles: ['es', 'en'] };
    expect(normalizeSettings(stored)).toEqual(stored);
  });

  it('los idiomas de subtítulos se limpian: esto acaba en una orden', () => {
    expect(parseLanguages('es, EN  pt-BR;es')).toEqual(['es', 'en', 'pt-br']);
    expect(parseLanguages('all, .*, --exec, e, español, es')).toEqual(['es']);
    expect(parseLanguages(['fr', 7, 'de'])).toEqual(['fr', 'de']);
    expect(parseLanguages('aa bb cc dd ee ff gg hh')).toHaveLength(6);
    expect(parseLanguages(null)).toEqual([]);
  });
});

describe('qué se le pide al ayudante', () => {
  it('vídeo con los valores de siempre no añade nada: un ayudante antiguo recibe lo mismo que antes', () => {
    expect(hostOptions({ mode: 'video' }, DEFAULT_SETTINGS, old)).toEqual({ ok: true, options: {} });
    expect(hostOptions({ mode: 'video', maxHeight: 720.4 }, DEFAULT_SETTINGS, old)).toEqual({ ok: true, options: { maxHeight: 720 } });
  });

  it('solo audio lleva el formato de las opciones y no lleva calidad', () => {
    const settings = { ...DEFAULT_SETTINGS, audioFormat: 'm4a' as const, container: 'mkv' as const, subtitles: ['es'] };
    expect(hostOptions({ mode: 'audio', maxHeight: 1080 }, settings, current)).toEqual({
      ok: true,
      options: { mode: 'audio', audioFormat: 'm4a' },
    });
  });

  it('a un ayudante antiguo no se le pide audio: bajaría el vídeo sin avisar', () => {
    const refused = hostOptions({ mode: 'audio' }, DEFAULT_SETTINGS, old);
    expect(refused).toEqual({ ok: false, error: expect.stringContaining(OUTDATED_HINT) });
  });

  it('solo audio necesita ffmpeg', () => {
    const refused = hostOptions({ mode: 'audio' }, DEFAULT_SETTINGS, { ...current, ffmpeg: false });
    expect(refused.ok).toBe(false);
  });

  it('contenedor y subtítulos solo van a quien los entiende', () => {
    const settings = { ...DEFAULT_SETTINGS, container: 'mkv' as const, subtitles: ['es', 'en'] };
    expect(hostOptions({ mode: 'video' }, settings, current)).toEqual({ ok: true, options: { container: 'mkv', subtitles: ['es', 'en'] } });
    expect(hostOptions({ mode: 'video' }, settings, old)).toEqual({ ok: true, options: {} });
    expect(hostOptions({ mode: 'video' }, settings, { ...current, features: ['audio'] })).toEqual({ ok: true, options: {} });
  });

  it('sabe qué anuncia cada ayudante', () => {
    expect(supports(current, 'audio')).toBe(true);
    expect(supports(old, 'audio')).toBe(false);
    expect(supports(undefined, 'audio')).toBe(false);
    expect(supports({ available: false, features: ['audio'] }, 'audio')).toBe(false);
    expect(helperOutdated(old)).toBe(true);
    expect(helperOutdated(current)).toBe(false);
    // Uno que no está no es "antiguo": es otro aviso.
    expect(helperOutdated({ available: false })).toBe(false);
    expect(helperOutdated(undefined)).toBe(false);
  });

  it('la tecla marcada es la mayor calidad que no pasa del tope', () => {
    expect(defaultHeight([1080, 720, 480], null)).toBeUndefined();
    expect(defaultHeight([1080, 720, 480], 720)).toBe(720);
    expect(defaultHeight([1080, 720, 480], 1440)).toBe(1080);
    expect(defaultHeight([1080, 540, 360], 720)).toBe(540);
    // Todas pasan del tope: se queda en "la mejor", que es lo que hará yt-dlp.
    expect(defaultHeight([2160, 1440], 720)).toBeUndefined();
    expect(defaultHeight([], 720)).toBeUndefined();
  });
});

describe('avisos según el sistema', () => {
  it('reconoce el sistema del navegador', () => {
    expect(['mac', 'win', 'linux', 'android', 'cros', undefined].map(osFromPlatform)).toEqual(['mac', 'win', 'linux', 'other', 'other', 'other']);
  });

  it('el instalador se llama distinto en Windows', () => {
    expect(installerName('win')).toBe('host\\install.bat');
    expect(installerName('linux')).toBe('host/install.sh');
    expect(installerName('mac')).toBe('host/install.sh');
    expect(helperMissingHint('win')).toContain('host\\install.bat');
    expect(helperMissingHint('linux')).toContain('github.com/naelserin1/offloader');
  });

  it('cada sistema instala lo que falta a su manera', () => {
    expect(cryptoHint('linux')).toContain('python-pycryptodomex');
    expect(cryptoHint('mac')).toContain('brew install yt-dlp');
    expect(cryptoHint('win')).toContain('winget install yt-dlp.yt-dlp');
    expect(cryptoHint('mac')).not.toContain('pacman');
    expect(jsRuntimeHint('mac')).toContain('brew install deno');
    expect(jsRuntimeHint('win')).toContain('winget');
    expect(jsRuntimeHint('linux')).toContain('deno');
  });

  it('en un Mac la tecla del gesto es Opción', () => {
    expect(gestureKey('mac')).toContain('Opción');
    expect(gestureKey('win')).toBe('Alt');
    expect(gestureKey('linux')).toBe('Alt');
  });
});

describe('panel de seguridad en cada sistema', () => {
  const seal = (helper: HelperStatus, id: string, os: 'linux' | 'mac' | 'win' = 'linux') =>
    securityPosture({ enabled: true, helper, pageUrl: 'https://academia.test/clase/1', os }).find((s) => s.id === id)!;

  it('en Linux sin bubblewrap es un aviso con arreglo', () => {
    const isolation = seal({ ...current, sandbox: false }, 'isolation');
    expect(isolation.state).toBe('warn');
    expect(isolation.detail).toContain('bubblewrap');
  });

  it('en macOS y Windows no hay aislamiento: se dice, sin pedir lo imposible', () => {
    for (const platform of ['mac', 'win'] as const) {
      const helper = { ...current, platform, sandbox: false, cookiesInMemory: false };
      const isolation = seal(helper, 'isolation', platform);
      expect(isolation.state).toBe('info');
      expect(isolation.detail).not.toContain('bubblewrap:');
      expect(isolation.detail).toContain('solo existe en Linux');
      expect(seal(helper, 'session', platform).state).toBe('info');
    }
    expect(seal({ ...current, platform: 'mac', sandbox: false }, 'isolation').detail).toContain('macOS');
    expect(seal({ ...current, platform: 'win', sandbox: false }, 'isolation').detail).toContain('Windows');
  });

  it('un ayudante antiguo, que no dice su sistema, se trata como Linux', () => {
    expect(seal({ ...old, sandbox: false }, 'isolation').state).toBe('warn');
    expect(seal({ ...old, cookiesInMemory: false }, 'session').state).toBe('warn');
  });

  it('sin ayudante, la instrucción es la del sistema del navegador', () => {
    expect(seal({ available: false }, 'isolation', 'win').detail).toContain('host\\install.bat');
    expect(seal({ available: false }, 'isolation', 'mac').detail).toContain('host/install.sh');
  });
});

describe('nombres y textos', () => {
  it('saca el nombre del archivo de una ruta de cualquier sistema', () => {
    expect(baseName('/home/ana/Videos/Offloader/Clase 1.mp4')).toBe('Clase 1.mp4');
    expect(baseName('C:\\Users\\Ana\\Videos\\Offloader\\Clase 1.mp4')).toBe('Clase 1.mp4');
    expect(baseName('/Users/ana/Movies/Offloader/a\\b.mp4')).toBe('b.mp4');
    expect(baseName('suelto.mp3')).toBe('suelto.mp3');
    expect(baseName(undefined)).toBe('');
  });

  it('el aviso de la página no enseña la carpeta personal, tampoco en Windows', () => {
    const job: DownloadJob = {
      id: 'j', tabId: 1, name: 'Clase', kind: 'hls', status: 'done', startedAt: 0,
      path: 'C:\\Users\\Ana\\Videos\\Offloader\\Clase.mp4',
    };
    expect(toastForJob(job).text).toBe('Guardado: Clase.mp4');
  });

  it('con solo audio no se dice que se une vídeo y audio', () => {
    expect(processingText({ mode: 'audio' })).toContain('audio');
    expect(processingText({ mode: 'audio' })).not.toContain('Uniendo');
    expect(processingText({})).toBe('Uniendo vídeo y audio…');
  });
});
