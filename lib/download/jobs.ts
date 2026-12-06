import type { DownloadJob, HostEvent, JobStatus } from '../types';

/**
 * Transformaciones puras de la lista de descargas. Quien la persiste es
 * `jobs-store.ts`; aquí no se toca ninguna API del navegador.
 */

/** Cuántas descargas se recuerdan. Las terminadas más antiguas se van primero. */
export const MAX_JOBS = 30;

const ACTIVE: readonly JobStatus[] = ['starting', 'queued', 'downloading', 'processing'];

export const isActive = (job: DownloadJob): boolean => ACTIVE.includes(job.status);

export function activeJobs(jobs: readonly DownloadJob[]): DownloadJob[] {
  return jobs.filter(isActive);
}

/** Añade una descarga al principio de la lista. */
export function addJob(jobs: readonly DownloadJob[], job: DownloadJob): DownloadJob[] {
  const next = [job, ...jobs.filter((j) => j.id !== job.id)];
  if (next.length <= MAX_JOBS) return next;
  // Sobran: fuera las terminadas más antiguas; las que están en marcha no se tocan.
  const keep = new Set(next.map((j) => j.id));
  for (const old of [...next].reverse()) {
    if (keep.size <= MAX_JOBS) break;
    if (!isActive(old)) keep.delete(old.id);
  }
  return next.filter((j) => keep.has(j.id));
}

const defined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

/** Aplica lo que cuenta el ayudante sobre una descarga. */
export function applyEvent(jobs: readonly DownloadJob[], event: HostEvent, now: number): DownloadJob[] {
  // Las respuestas sobre la carpeta de destino no son de ninguna descarga.
  if (event.type === 'pong' || event.type === 'folder' || event.type === 'waiting') return [...jobs];
  if (!('id' in event) || event.id === undefined) return [...jobs];
  return jobs.map((job): DownloadJob => {
    // Una descarga ya cerrada no se reabre por un evento rezagado.
    if (job.id !== event.id || !isActive(job)) return job;
    switch (event.type) {
      case 'progress':
        // Esperando turno: aún no hay nada que medir.
        if (event.stage === 'queued') return { ...job, status: 'queued', speed: undefined, eta: undefined };
        return {
          ...job,
          status: event.stage,
          percent: defined(event.percent) ?? job.percent,
          speed: event.stage === 'downloading' ? defined(event.speed) : undefined,
          eta: event.stage === 'downloading' ? defined(event.eta) : undefined,
          totalBytes: defined(event.totalBytes) ?? job.totalBytes,
        };
      case 'done':
        return { ...job, status: 'done', percent: 100, speed: undefined, eta: undefined, path: event.path, size: event.size, finishedAt: now };
      case 'cancelled':
        return { ...job, status: 'cancelled', speed: undefined, eta: undefined, finishedAt: now };
      case 'error':
        return { ...job, status: 'error', speed: undefined, eta: undefined, error: event.message, finishedAt: now };
    }
  });
}

/** Marca como fallidas todas las que estaban en marcha (el ayudante se cerró). */
export function failActive(jobs: readonly DownloadJob[], message: string, now: number): DownloadJob[] {
  return jobs.map((job) =>
    isActive(job) ? { ...job, status: 'error', speed: undefined, eta: undefined, error: message, finishedAt: now } : job,
  );
}

export function clearFinished(jobs: readonly DownloadJob[]): DownloadJob[] {
  return jobs.filter(isActive);
}
