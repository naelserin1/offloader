import { pageProviderById } from '../detect/pages';
import type { Candidate } from '../types';

/**
 * ¿Se manda la sesión del usuario si no dice nada?
 *
 * Sí en todo lo que sale de la página que está viendo (streams, archivos,
 * reproductores incrustados): casi siempre es contenido de pago que sin sesión
 * no baja, y las cookies ya van acotadas por sitio. En la página de una
 * plataforma pública (YouTube…) no: el vídeo baja igual, y usar tu cuenta con
 * una herramienta automática puede hacer que la plataforma la limite.
 */
export function defaultSession(candidate: Pick<Candidate, 'kind' | 'provider'>): boolean {
  if (candidate.kind !== 'page') return true;
  return pageProviderById(candidate.provider)?.session ?? false;
}
