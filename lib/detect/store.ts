import { browser } from 'wxt/browser';
import type { TabState } from '../types';
import { emptyTab } from './state';

/**
 * Estado por pestaña en `storage.session`: sobrevive a los reinicios del service
 * worker y solo lo pueden leer las páginas de la extensión, no los content scripts.
 */

const keyFor = (tabId: number) => `tab:${tabId}`;

/**
 * Cola por pestaña para que dos eventos seguidos no se pisen al leer-modificar-
 * guardar. No es estado: si el service worker se reinicia, simplemente empieza vacía.
 */
const queues = new Map<number, Promise<unknown>>();

function enqueue<T>(tabId: number, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(tabId) ?? Promise.resolve()).then(task, task);
  queues.set(tabId, next);
  const release = () => {
    if (queues.get(tabId) === next) queues.delete(tabId);
  };
  next.then(release, release);
  return next;
}

export async function readTab(tabId: number): Promise<TabState> {
  const key = keyFor(tabId);
  const stored = await browser.storage.session.get(key);
  // Los valores por defecto cubren estados guardados por una versión anterior.
  return { ...emptyTab(), ...(stored[key] as Partial<TabState> | undefined) };
}

/** Aplica un cambio al estado de la pestaña. Si `change` devuelve el mismo objeto, no escribe. */
export function updateTab(tabId: number, change: (state: TabState) => TabState): Promise<TabState> {
  return enqueue(tabId, async () => {
    const before = await readTab(tabId);
    const after = change(before);
    if (after !== before) await browser.storage.session.set({ [keyFor(tabId)]: after });
    return after;
  });
}

export function forgetTab(tabId: number): Promise<void> {
  return enqueue(tabId, () => browser.storage.session.remove(keyFor(tabId)));
}

/** Borra lo guardado de todas las pestañas (al apagar). Devuelve sus identificadores. */
export async function forgetAllTabs(): Promise<number[]> {
  // Primero se deja terminar lo que estuviera a medias, para que no reescriba después.
  await Promise.allSettled([...queues.values()]);
  const all = await browser.storage.session.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith('tab:'));
  if (keys.length > 0) await browser.storage.session.remove(keys);
  return keys.map((key) => Number(key.slice('tab:'.length))).filter(Number.isInteger);
}

/** Avisa cada vez que cambia el estado de la pestaña. Devuelve la función para dejar de escuchar. */
export function watchTab(tabId: number, onChange: (state: TabState) => void): () => void {
  const key = keyFor(tabId);
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    const change = changes[key];
    if (area !== 'session' || !change) return;
    onChange({ ...emptyTab(), ...(change.newValue as Partial<TabState> | undefined) });
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
