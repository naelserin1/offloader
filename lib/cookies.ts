import { browser } from 'wxt/browser';
import { crossSiteCookieAllowed, sameSite } from './security/origin';
import type { HostCookie } from './types';

/**
 * Cookies de sesión para una descarga. Reglas fijas:
 *  - solo al descargar, y solo viajan al ayudante local;
 *  - las de la página que el usuario está viendo, enteras;
 *  - las de la URL del vídeo, enteras solo si es del mismo sitio que la página.
 *    Si es de otro sitio, solo las que ese sitio marcó como `SameSite=None`.
 *
 * Lo último importa porque la página decide qué URL aparece como vídeo: sin esa
 * regla, una web cualquiera podría hacer que se pidiera una URL de tu banco con
 * tu sesión del banco.
 */

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  hostOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
}

/** Quita repetidas (misma cookie vista desde dos URLs) y deja solo los campos que usa el ayudante. */
export function toHostCookies(cookies: readonly BrowserCookie[]): HostCookie[] {
  const seen = new Map<string, HostCookie>();
  for (const c of cookies) {
    seen.set(`${c.name}|${c.domain}|${c.path}`, {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      hostOnly: c.hostOnly,
      ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}),
    });
  }
  return [...seen.values()];
}

/** De las cookies de la URL del vídeo, cuáles pueden acompañar a la descarga. */
export function allowedForTarget(
  cookies: readonly BrowserCookie[],
  targetUrl: string,
  pageUrl: string,
): BrowserCookie[] {
  if (sameSite(targetUrl, pageUrl)) return [...cookies];
  return cookies.filter((c) => crossSiteCookieAllowed(c.sameSite));
}

const isHttp = (url: string | undefined): url is string => typeof url === 'string' && /^https?:\/\//i.test(url);

async function cookiesFor(url: string, storeId: string | undefined): Promise<BrowserCookie[]> {
  const base = { url, ...(storeId ? { storeId } : {}) };
  // `partitionKey: {}` incluye también las cookies particionadas por sitio;
  // `firstPartyDomain: null` (solo Firefox) las aisladas por primera parte.
  const wide = { ...base, partitionKey: {}, ...(import.meta.env.FIREFOX ? { firstPartyDomain: null } : {}) };
  try {
    return (await browser.cookies.getAll(wide as never)) as BrowserCookie[];
  } catch {
    return (await browser.cookies.getAll(base).catch(() => [])) as BrowserCookie[];
  }
}

/**
 * Reúne las cookies para descargar `targetUrl` desde la pestaña que muestra
 * `pageUrl`. `storeId` es el contenedor de la pestaña (en Firefox, cada
 * contenedor tiene sus cookies).
 */
export async function collectCookies(
  targetUrl: string,
  pageUrl: string | undefined,
  storeId?: string,
): Promise<HostCookie[]> {
  const all: BrowserCookie[] = [];
  if (isHttp(pageUrl)) all.push(...(await cookiesFor(pageUrl, storeId)));
  if (isHttp(targetUrl)) {
    const forTarget = await cookiesFor(targetUrl, storeId);
    all.push(...(isHttp(pageUrl) ? allowedForTarget(forTarget, targetUrl, pageUrl) : forTarget.filter((c) => crossSiteCookieAllowed(c.sameSite))));
  }
  return toHostCookies(all);
}
