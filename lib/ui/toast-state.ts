import type { QuickPick } from '../download/router';
import { baseName, formatSpeed } from '../format';
import type { DownloadJob, ToastState } from '../types';

/** Qué se está haciendo cuando la descarga ya bajó y falta dejar el archivo listo. */
export function processingText(job: Pick<DownloadJob, 'mode'>): string {
  return job.mode === 'audio' ? 'Preparando el audio…' : 'Uniendo vídeo y audio…';
}

/** Aviso de la página para una descarga lanzada con el gesto. */
export function toastForJob(job: DownloadJob): ToastState {
  const base = { id: job.id, title: job.name, jobId: job.id };
  switch (job.status) {
    case 'starting':
      return { ...base, state: 'starting', text: 'Preparando la descarga…' };
    case 'queued':
      return { ...base, state: 'starting', text: 'En cola: empieza cuando acabe otra descarga.' };
    case 'downloading': {
      const percent = job.percent === undefined ? undefined : Math.floor(job.percent);
      const parts = [percent === undefined ? 'Descargando' : `Descargando · ${percent} %`];
      if (job.speed) parts.push(formatSpeed(job.speed));
      return { ...base, state: 'downloading', text: parts.join(' · '), ...(percent === undefined ? {} : { percent }) };
    }
    case 'processing':
      return { ...base, state: 'processing', text: processingText(job), percent: 100 };
    case 'done':
      // Solo el nombre: la ruta de la carpeta personal no se enseña dentro de una página ajena.
      return { ...base, state: 'done', text: `Guardado: ${baseName(job.path) || job.name}` };
    case 'cancelled':
      return { ...base, state: 'cancelled', text: 'Descarga cancelada' };
    case 'error':
      return { ...base, state: 'error', text: job.error ?? 'No se pudo descargar' };
  }
}

/** Aviso cuando el gesto no llega a lanzar nada. `null` si sí hay algo que bajar. */
export function toastForPick(pick: QuickPick, id: string): ToastState | null {
  switch (pick.kind) {
    case 'one':
      return null;
    case 'ambiguous':
      return {
        id,
        state: 'info',
        title: 'Offloader',
        text: `Hay ${pick.count} vídeos posibles en esta página. Abre Offloader para elegir cuál.`,
      };
    case 'drm':
      return { id, state: 'error', title: 'Offloader', text: 'Este vídeo está protegido con DRM y no se puede descargar.' };
    case 'none':
      return {
        id,
        state: 'info',
        title: 'Offloader',
        text: 'No he visto de dónde se carga este vídeo. Recarga la página, dale a reproducir y repite el gesto.',
      };
  }
}
