/**
 * Decisiones de origen que protegen al usuario de la página que está viendo:
 * a qué URL se le pueden mandar sus cookies y cuáles puede releer la extensión
 * por su cuenta. La página controla qué URLs aparecen como "vídeos", así que
 * nada de esto se fía de ella.
 */

/** Segundos niveles genéricos bajo un dominio de país: `co.uk`, `com.ar`, `gob.es`… */
const COUNTRY_SECOND_LEVELS = new Set(['co', 'com', 'org', 'net', 'gov', 'gob', 'edu', 'ac', 'or', 'ne', 'go', 'mil', 'nom']);

/**
 * Sufijos donde cada subdominio es de un dueño distinto. No es la lista pública
 * completa (el navegador no la ofrece a las extensiones): cubre los alojamientos
 * habituales. Lo que falte se trata como un solo sitio, que es el fallo permisivo;
 * por eso conviene ampliar la lista y no confiar en ella a ciegas.
 */
const SHARED_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'r2.dev', 'vercel.app', 'netlify.app',
  'web.app', 'firebaseapp.com', 'appspot.com', 'herokuapp.com', 'onrender.com', 'fly.dev',
  'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 'b-cdn.net', 'blogspot.com',
  'wordpress.com', 'glitch.me', 'repl.co', 'ngrok.io', 'ngrok-free.app',
]);

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * "Sitio" de una URL: el dominio registrable aproximado (academia.test para
 * api.academia.test). Una IP o un nombre sin puntos son su propio sitio. `null` si
 * no es una URL http(s).
 */
export function siteOf(url: string): string | null {
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (host === '' ) return null;
  if (IPV4.test(host) || host.includes(':') || !host.includes('.')) return host;

  const labels = host.split('.');
  const lastTwo = labels.slice(-2).join('.');
  const [second, top] = labels.slice(-2) as [string, string];
  const sharedSuffix = SHARED_SUFFIXES.has(lastTwo) || (top.length === 2 && COUNTRY_SECOND_LEVELS.has(second));
  const take = sharedSuffix ? 3 : 2;
  // El propio sufijo compartido (p. ej. "github.io" a secas) no es sitio de nadie más.
  return labels.slice(-take).join('.');
}

/** Mismo sitio = mismo dominio registrable. Dos URLs no válidas nunca lo son. */
export function sameSite(a: string, b: string): boolean {
  const siteA = siteOf(a);
  return siteA !== null && siteA === siteOf(b);
}

/** Direcciones de la propia máquina o de la red local. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/\.(local|lan|internal|intranet|home\.arpa)$/.test(host)) return true;

  if (IPV4.test(host)) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (host.includes(':')) {
    return host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:');
  }
  // Un nombre sin puntos solo se resuelve dentro de la red local.
  return !host.includes('.');
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Cómo puede releer la extensión, por su cuenta, un manifiesto visto en una pestaña. */
export type InspectPolicy = 'with-session' | 'anonymous' | 'never';

/**
 * - `never`: la URL apunta a la red local y la página no. Una web pública no
 *   debe poder usar la extensión para tantear el router o servicios locales.
 * - `with-session`: mismo sitio que la página; son las cookies que el propio
 *   reproductor ya manda.
 * - `anonymous`: otro sitio (un CDN). Se relee sin cookies.
 */
export function inspectPolicy(manifestUrl: string, pageUrl: string): InspectPolicy {
  const target = hostOf(manifestUrl);
  const page = hostOf(pageUrl);
  if (!target || siteOf(manifestUrl) === null) return 'never';
  if (isPrivateHost(target) && !(page && isPrivateHost(page))) return 'never';
  return sameSite(manifestUrl, pageUrl) ? 'with-session' : 'anonymous';
}

/**
 * ¿Se le manda esta cookie a una URL que no es del sitio de la página? Solo si
 * el propio sitio la marcó para uso entre sitios (`SameSite=None`), que es lo
 * que haría el navegador.
 */
export function crossSiteCookieAllowed(sameSiteAttribute: string | undefined): boolean {
  return sameSiteAttribute === 'no_restriction';
}
