import { describe, expect, it } from 'vitest';
import {
  OUTDATED_HINT,
  defaultAudioLang,
  defaultHeight,
  documentOptions,
  helperOutdated,
  hostOptions,
  missingFeatures,
  supports,
} from '../../lib/download/options';
import { baseName, folderLabel, freeSpaceLabel } from '../../lib/format';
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
/** El ayudante de esta versión: además sabe de carpetas, documentos, idiomas y cola. */
const latest: HelperStatus = {
  ...current,
  version: '0.3.0',
  features: ['audio', 'container', 'subtitles', 'folder', 'documents', 'audiolang', 'queue'],
  recentDirs: ['/home/ana/Cine'],
  freeBytes: 120 * 1024 ** 3,
  picker: true,
};
/** El ayudante de la 0.1.0: responde, pero no anuncia nada. */
const old: HelperStatus = { available: true, version: '0.1.0', ytDlp: '2026.11.23', ffmpeg: true, crypto: true, sandbox: true };

describe('ajustes', () => {
  it('lo que falta o está roto vuelve a su valor por defecto', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ enabled: false })).toEqual({ ...DEFAULT_SETTINGS, enabled: false });
    expect(
      normalizeSettings({ maxHeight: 999, mode: 'todo', audioFormat: 'flac', container: 'avi', gesture: 'sí', subtitles: 5, audioLangs: 7 }),
    ).toEqual(DEFAULT_SETTINGS);
  });

  it('conserva lo válido', () => {
    const stored = {
      enabled: true, gesture: false, maxHeight: 720, mode: 'audio', audioFormat: 'opus', container: 'mkv',
      subtitles: ['es', 'en'], audioLangs: ['es', 'en'],
    };
    expect(normalizeSettings(stored)).toEqual(stored);
  });

  it('unos ajustes de la versión anterior siguen valiendo: el idioma del audio empieza vacío', () => {
    const before = { enabled: true, gesture: true, maxHeight: null, mode: 'video', audioFormat: 'mp3', container: 'mp4', subtitles: ['es'] };
    expect(normalizeSettings(before)).toEqual({ ...before, audioLangs: [] });
    expect(normalizeSettings({ audioLangs: ['es', 'en', 'fr', 'de', 'it', 'pt'] }).audioLangs).toHaveLength(4);
    expect(normalizeSettings({ audioLangs: ['--exec', 'es'] }).audioLangs).toEqual(['es']);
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
    // El de la versión anterior también: le falta lo que trae esta.
    expect(helperOutdated(current)).toBe(true);
    expect(helperOutdated(latest)).toBe(false);
    // Uno que no está no es "antiguo": es otro aviso.
    expect(helperOutdated({ available: false })).toBe(false);
    expect(helperOutdated(undefined)).toBe(false);
  });

  it('dice con sus nombres lo que a cada ayudante le falta', () => {
    expect(missingFeatures(latest)).toEqual([]);
    expect(missingFeatures(current)).toEqual(['elegir la carpeta', 'presentaciones y documentos', 'idioma del audio', 'cola de descargas']);
    expect(missingFeatures(old)).toHaveLength(7);
    expect(missingFeatures(old).slice(0, 3)).toEqual(['solo audio', 'MKV', 'subtítulos']);
    expect(missingFeatures({ available: false })).toEqual([]);
    expect(missingFeatures(undefined)).toEqual([]);
  });

  it('el idioma del audio y la cola solo se piden a quien los entiende', () => {
    const settings = { ...DEFAULT_SETTINGS, audioLangs: ['es', 'en'] };
    expect(hostOptions({ mode: 'video' }, settings, latest)).toEqual({ ok: true, options: { audioLangs: ['es', 'en'], queue: true } });
    // Uno anterior recibe exactamente lo de antes.
    expect(hostOptions({ mode: 'video' }, settings, current)).toEqual({ ok: true, options: {} });
    expect(hostOptions({ mode: 'video' }, settings, old)).toEqual({ ok: true, options: {} });
    // Sin preferencia no se pide idioma, pero sí cola.
    expect(hostOptions({ mode: 'video', maxHeight: 720 }, DEFAULT_SETTINGS, latest)).toEqual({ ok: true, options: { maxHeight: 720, queue: true } });
  });

  it('el idioma elegido para un vídeo manda sobre el de las opciones', () => {
    const settings = { ...DEFAULT_SETTINGS, audioLangs: ['es'] };
    expect(hostOptions({ mode: 'video', audioLang: 'EN' }, settings, latest)).toMatchObject({ options: { audioLangs: ['en'] } });
    expect(hostOptions({ mode: 'audio', audioLang: 'en' }, settings, latest)).toEqual({
      ok: true,
      options: { mode: 'audio', audioFormat: 'mp3', audioLangs: ['en'], queue: true },
    });
    // Lo que no parece un idioma no llega a la orden: vale el de las opciones.
    for (const bad of ['--exec', 'es;rm', '', 'x', 'español']) {
      expect(hostOptions({ mode: 'video', audioLang: bad }, settings, latest)).toMatchObject({ options: { audioLangs: ['es'] } });
    }
  });

  it('un documento solo se pide a un ayudante que sepa guardarlos', () => {
    expect(documentOptions('pdf', latest)).toEqual({ ok: true, options: { document: { format: 'pdf' }, queue: true } });
    expect(documentOptions('pptx', { ...latest, features: ['documents'] })).toEqual({ ok: true, options: { document: { format: 'pptx' } } });
    for (const helper of [current, old]) {
      expect(documentOptions('pdf', helper)).toEqual({ ok: false, error: expect.stringContaining(OUTDATED_HINT) });
    }
  });

  it('el idioma marcado es el primero de los preferidos que el vídeo trae', () => {
    expect(defaultAudioLang(['en', 'es'], ['es', 'en'])).toBe('es');
    expect(defaultAudioLang(['en', 'fr'], ['es', 'fr'])).toBe('fr');
    expect(defaultAudioLang(['es-419', 'en'], ['es'])).toBe('es-419');
    expect(defaultAudioLang(['es'], ['es-es'])).toBe('es');
    expect(defaultAudioLang(['en', 'fr'], ['es'])).toBeUndefined();
    expect(defaultAudioLang(['en', 'es'], [])).toBeUndefined();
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

  it('aislado: desde la 0.3 ni siquiera ve lo que ya hay en la carpeta de destino', () => {
    const now = seal(latest, 'isolation');
    expect(now.state).toBe('ok');
    expect(now.detail).toContain('zona de trabajo');
    expect(now.detail).toContain('/home/ana/Videos/Offloader');
    // Uno anterior escribía directamente en el destino, y así se dice.
    const before = seal(current, 'isolation');
    expect(before.detail).toContain('solo pueden escribir en /home/ana/Videos/Offloader');
    expect(before.detail).not.toContain('zona de trabajo');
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

  it('una descarga que espera su turno lo dice, y se puede cancelar desde el aviso', () => {
    const job: DownloadJob = { id: 'j', tabId: 1, name: 'Película', kind: 'hls', status: 'queued', startedAt: 0 };
    expect(toastForJob(job)).toMatchObject({ state: 'starting', jobId: 'j', text: expect.stringContaining('En cola') });
  });

  it('la carpeta en corto, venga de donde venga', () => {
    expect(folderLabel('/home/ana/Videos/Offloader')).toBe('Videos › Offloader');
    expect(folderLabel('C:\\Users\\Ana\\Videos\\Offloader')).toBe('Videos › Offloader');
    expect(folderLabel('/run/media/ana/USB/')).toBe('ana › USB');
    expect(folderLabel('D:\\')).toBe('D:');
    expect(folderLabel('/')).toBe('/');
    expect(folderLabel(undefined)).toBe('');
  });

  it('el sitio libre solo se dice si se sabe', () => {
    expect(freeSpaceLabel(120 * 1024 ** 3)).toBe('120,00 GB libres');
    expect(freeSpaceLabel(0)).toBe('1 KB libres');
    expect(freeSpaceLabel(null)).toBe('');
    expect(freeSpaceLabel(undefined)).toBe('');
    expect(freeSpaceLabel(-1)).toBe('');
  });

  it('con solo audio no se dice que se une vídeo y audio', () => {
    expect(processingText({ mode: 'audio' })).toContain('audio');
    expect(processingText({ mode: 'audio' })).not.toContain('Uniendo');
    expect(processingText({})).toBe('Uniendo vídeo y audio…');
  });
});
