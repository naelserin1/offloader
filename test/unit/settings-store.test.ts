import { beforeEach, describe, expect, it, vi } from 'vitest';

// Un storage.local de mentira, lento a propósito: entre leer y escribir pasa
// tiempo, que es cuando dos guardados seguidos pueden pisarse.
const fake = vi.hoisted(() => ({ data: {} as Record<string, unknown>, failNextSet: false }));

vi.mock('wxt/browser', () => {
  const pause = () => new Promise((done) => setTimeout(done, 5));
  return {
    browser: {
      storage: {
        local: {
          async get(key: string) {
            await pause();
            return key in fake.data ? { [key]: structuredClone(fake.data[key]) } : {};
          },
          async set(items: Record<string, unknown>) {
            await pause();
            if (fake.failNextSet) {
              fake.failNextSet = false;
              throw new Error('sin espacio');
            }
            Object.assign(fake.data, structuredClone(items));
          },
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
  };
});

import { DEFAULT_SETTINGS, readSettings, writeSettings } from '../../lib/settings';

describe('guardar ajustes', () => {
  beforeEach(() => {
    for (const key of Object.keys(fake.data)) delete fake.data[key];
    fake.failNextSet = false;
  });

  it('dos cambios seguidos se guardan los dos', async () => {
    // Lo que pasa al salir de la caja de idiomas pulsando una tecla: dos guardados sin esperar.
    const first = writeSettings({ subtitles: ['es'] });
    const second = writeSettings({ container: 'mkv' });
    const third = writeSettings({ gesture: false });
    await Promise.all([first, second, third]);
    expect(await readSettings()).toEqual({ ...DEFAULT_SETTINGS, subtitles: ['es'], container: 'mkv', gesture: false });
    // Cada uno devuelve los ajustes tal como quedaron tras él, en orden.
    expect((await first).container).toBe('mp4');
    expect((await second).container).toBe('mkv');
    expect((await third).subtitles).toEqual(['es']);
  });

  it('un guardado que falla no atasca a los siguientes', async () => {
    fake.failNextSet = true;
    const failed = writeSettings({ mode: 'audio' });
    const next = writeSettings({ maxHeight: 720 });
    await expect(failed).rejects.toThrow('sin espacio');
    await next;
    expect(await readSettings()).toEqual({ ...DEFAULT_SETTINGS, maxHeight: 720 });
  });

  it('lo que se guarda siempre está normalizado', async () => {
    await writeSettings({ maxHeight: 999 as never, audioFormat: 'flac' as never });
    expect(await readSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
