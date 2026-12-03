import { browser } from 'wxt/browser';

/** Ajustes del usuario. Viven en `storage.local`: sobreviven a reiniciar el navegador. */
export interface Settings {
  /** Interruptor general. Apagado, Offloader no observa ni guarda nada. */
  enabled: boolean;
}

export const DEFAULT_SETTINGS: Settings = { enabled: true };

const KEY = 'settings';

/** Convierte lo guardado (que puede venir de otra versión, o estar roto) en ajustes válidos. */
export function normalizeSettings(raw: unknown): Settings {
  const stored = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : DEFAULT_SETTINGS.enabled,
  };
}

export async function readSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(KEY);
  return normalizeSettings(stored[KEY]);
}

export async function writeSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = normalizeSettings({ ...(await readSettings()), ...patch });
  await browser.storage.local.set({ [KEY]: next });
  return next;
}

/** Avisa cuando cambian los ajustes. Devuelve la función para dejar de escuchar. */
export function watchSettings(onChange: (settings: Settings) => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    const change = changes[KEY];
    if (area !== 'local' || !change) return;
    onChange(normalizeSettings(change.newValue));
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
