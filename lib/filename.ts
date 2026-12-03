import type { PageTitle } from './types';

const MAX_LENGTH = 120;

/** Deja un texto apto como nombre de archivo (el ayudante lo vuelve a sanear por su cuenta). */
export function cleanName(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[/\\:*?"<>|%]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, MAX_LENGTH)
    .trim();
}

/** Nombre a partir de la ruta: `/curso/redes/clase/12` → "curso redes clase 12". */
export function nameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const words = u.pathname
      .split('/')
      .filter(Boolean)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join(' ')
      .replace(/[-_]+/g, ' ');
    return cleanName(words) || cleanName(u.hostname);
  } catch {
    return '';
  }
}

/**
 * Nombre propuesto para el archivo. Un título de página que no dice más que el
 * nombre del sitio no distingue una clase de otra: en ese caso se completa con
 * la ruta, que sí cambia de clase a clase.
 */
export function proposeName(title: PageTitle | undefined, pageUrl: string): string {
  const fromUrl = nameFromUrl(pageUrl);
  const candidates = [title?.h1, title?.og, title?.doc].map((t) => cleanName(t ?? '')).filter(Boolean);
  const best = candidates[0];
  if (!best) return fromUrl || 'video';

  let site = '';
  try {
    site = new URL(pageUrl).hostname.replace(/^www\./, '').split('.')[0] ?? '';
  } catch {
    // Sin URL válida no hay con qué comparar.
  }
  const generic = best.length < 4 || (site !== '' && best.toLowerCase().replace(/\s+/g, '') === site.toLowerCase());
  if (generic && fromUrl) return cleanName(`${best} ${fromUrl}`);
  return best;
}
