import { browser } from 'wxt/browser';
import type { DownloadJob } from '../types';

/** Lista de descargas en `storage.session`: la comparten background y popup. */

const KEY = 'downloads';

/** Cola para que dos eventos seguidos no se pisen al leer-modificar-guardar. */
let queue: Promise<unknown> = Promise.resolve();

export async function readJobs(): Promise<DownloadJob[]> {
  const stored = await browser.storage.session.get(KEY);
  return (stored[KEY] as DownloadJob[] | undefined) ?? [];
}

export function updateJobs(change: (jobs: DownloadJob[]) => DownloadJob[]): Promise<DownloadJob[]> {
  const task = async () => {
    const after = change(await readJobs());
    await browser.storage.session.set({ [KEY]: after });
    return after;
  };
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
}

/** Avisa cada vez que cambia la lista. Devuelve la función para dejar de escuchar. */
export function watchJobs(onChange: (jobs: DownloadJob[]) => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    const change = changes[KEY];
    if (area !== 'session' || !change) return;
    onChange((change.newValue as DownloadJob[] | undefined) ?? []);
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
