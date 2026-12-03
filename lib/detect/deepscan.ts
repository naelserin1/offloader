import type { FrameReport } from '../types';

/**
 * Inspección bajo demanda de un frame: qué `<video>` hay (también dentro de
 * shadow DOM), de dónde tiran y qué iframes cuelgan. La inyecta el popup con
 * `scripting.executeScript`, así que funciona aunque el content script no esté.
 *
 * OJO: se serializa con `toString()` y se ejecuta en la página. Tiene que ser
 * autosuficiente: nada de imports, constantes del módulo ni funciones de fuera.
 */
export function deepScan(): FrameReport {
  const MAX_ELEMENTS = 60000;
  const MAX_HOSTS = 15;
  const videos: FrameReport['videos'] = [];
  const iframeHosts = new Set<string>();
  let visited = 0;

  const visit = (root: Document | ShadowRoot, inShadow: boolean): void => {
    for (const element of root.querySelectorAll('*')) {
      if (++visited > MAX_ELEMENTS) return;

      if (element.localName === 'video') {
        const video = element as HTMLVideoElement;
        const src = video.currentSrc || video.src || '';
        videos.push({
          source: src.startsWith('blob:') ? 'blob' : /^https?:/i.test(src) ? 'http' : video.srcObject ? 'stream' : 'none',
          eme: Boolean(video.mediaKeys),
          width: video.videoWidth,
          height: video.videoHeight,
          duration: Number.isFinite(video.duration) ? Math.round(video.duration) : null,
          inShadow,
        });
      } else if (element.localName === 'iframe') {
        try {
          const url = new URL((element as HTMLIFrameElement).src);
          if (/^https?:$/.test(url.protocol) && iframeHosts.size < MAX_HOSTS) iframeHosts.add(url.host);
        } catch {
          // iframe sin src o con uno que no es una URL.
        }
      }

      // Firefox deja ver los shadow roots cerrados desde un content script.
      const shadow =
        (element as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ??
        element.shadowRoot;
      if (shadow) visit(shadow, true);
    }
  };
  visit(document, false);

  const short = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const headings = document.querySelectorAll('h1');

  return {
    host: location.host,
    top: window.top === window,
    contentScript: Boolean((globalThis as { __offloaderContent?: boolean }).__offloaderContent),
    videos,
    iframeHosts: [...iframeHosts],
    title: {
      // Con varios <h1> no se sabe cuál es el de la clase.
      h1: headings.length === 1 ? short(headings[0]!.textContent) : '',
      og: short(document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content),
      doc: short(document.title),
    },
  };
}
