import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { psshSystems } from '@/lib/detect/drm';
import { matchEmbed } from '@/lib/detect/embeds';
import { readSettings, watchSettings } from '@/lib/settings';
import { createToaster } from '@/lib/ui/toast';
import type { BackgroundMessage, ContentMessage, DrmSystem } from '@/lib/types';

const SCAN_DELAY_MS = 500;
const MAX_URLS = 20;

/** Un frame sin vídeos ni reproductores no manda nada: así la mayoría de páginas no despiertan al background. */
const NOTHING = JSON.stringify({
  type: 'scan',
  scan: { videoCount: 0, mseCount: 0, emeCount: 0 },
  videos: [],
  embeds: [],
} satisfies ContentMessage);

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_start',

  main(ctx) {
    // Marca que lee la inspección bajo demanda (lib/detect/deepscan.ts).
    (globalThis as { __offloaderContent?: boolean }).__offloaderContent = true;

    let lastSent = NOTHING;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drmSeen: DrmSystem[] | undefined;
    const drmReported = new Set<DrmSystem>();

    function send(message: ContentMessage): void {
      if (ctx.isInvalid) return;
      try {
        browser.runtime.sendMessage(message).catch(() => {});
      } catch {
        // La extensión se recargó y este script quedó huérfano.
      }
    }

    function reportDrm(systems: DrmSystem[]): void {
      const fresh = systems.filter((s) => !drmReported.has(s));
      if (fresh.length === 0) return;
      for (const s of fresh) drmReported.add(s);
      send({ type: 'drm', systems: fresh });
    }

    function scan(): void {
      timer = undefined;
      if (ctx.isInvalid) return;

      const videos = new Set<string>();
      const elements = document.querySelectorAll('video');
      let mseCount = 0;
      let emeCount = 0;
      for (const video of elements) {
        const sources = [video.currentSrc, video.src, ...Array.from(video.querySelectorAll('source'), (s) => s.src)];
        for (const src of sources) {
          if (/^https?:\/\//i.test(src) && videos.size < MAX_URLS) videos.add(src);
        }
        if (sources.some((src) => src.startsWith('blob:'))) mseCount++;
        if (video.mediaKeys) emeCount++;
      }

      const embeds = new Set<string>();
      for (const frame of document.querySelectorAll<HTMLIFrameElement>('iframe[src]')) {
        if (embeds.size < MAX_URLS && matchEmbed(frame.src)) embeds.add(frame.src);
      }

      const message: ContentMessage = {
        type: 'scan',
        scan: { videoCount: elements.length, mseCount, emeCount },
        videos: [...videos],
        embeds: [...embeds],
      };
      const serialized = JSON.stringify(message);
      if (serialized !== lastSent) {
        lastSent = serialized;
        send(message);
      }
      // MediaKeys asignadas = el reproductor usa EME, aunque no hayamos visto el evento.
      if (emeCount > 0) reportDrm(drmSeen ?? ['unknown']);
    }

    /** Encendido: observa la página. Apagado: no mira nada ni manda nada. */
    let active = false;
    /** Alt + doble clic activado en las opciones. */
    let gesture = true;

    function schedule(): void {
      if (active && timer === undefined) timer = setTimeout(scan, SCAN_DELAY_MS);
    }

    // El evento `encrypted` salta cuando el vídeo trae datos de cifrado EME. No
    // burbujea, pero en fase de captura llega al documento.
    const onEncrypted = (event: Event): void => {
      if (!active) return;
      const { initDataType, initData } = event as MediaEncryptedEvent;
      const systems = initDataType === 'cenc' && initData ? psshSystems(initData) : [];
      drmSeen = systems.length > 0 ? systems : ['unknown'];
      reportDrm(drmSeen);
      schedule();
    };

    const observer = new MutationObserver(schedule);

    function forgetSent(): void {
      lastSent = NOTHING;
      drmReported.clear();
    }

    function start(): void {
      if (active || ctx.isInvalid) return;
      if (!document.documentElement) {
        document.addEventListener('DOMContentLoaded', start, { once: true });
        return;
      }
      active = true;
      forgetSent();
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src'],
      });
      schedule();
    }

    function stop(): void {
      active = false;
      observer.disconnect();
      clearTimeout(timer);
      timer = undefined;
      drmSeen = undefined;
      forgetSent();
    }

    // --- Gesto: Alt + doble clic sobre un vídeo ---------------------------------

    /** El `<video>` que hay bajo el puntero, aunque lo tape una capa del reproductor. */
    function videoAt(event: MouseEvent): HTMLVideoElement | null {
      const isVideo = (node: unknown): node is HTMLVideoElement =>
        node instanceof Element && node.localName === 'video';

      // Dentro de shadow DOM el vídeo solo aparece en el camino del evento.
      const inPath = event.composedPath().find(isVideo);
      if (inPath) return inPath;

      const stacked = document.elementsFromPoint(event.clientX, event.clientY).find(isVideo);
      if (stacked) return stacked;

      // Capas que no dejan pasar el puntero: se mira qué vídeo ocupa ese punto.
      for (const video of document.querySelectorAll('video')) {
        const rect = video.getBoundingClientRect();
        const inside =
          rect.width > 0 &&
          rect.height > 0 &&
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom;
        if (inside) return video;
      }
      return null;
    }

    const onDoubleClick = (event: MouseEvent): void => {
      // Sin Alt no se toca nada: el doble clic normal sigue siendo pantalla completa.
      // `isTrusted` descarta los clics que la propia página fabrique con dispatchEvent.
      if (!active || !gesture || !event.altKey || !event.isTrusted || event.button !== 0) return;
      const video = videoAt(event);
      if (!video) return;

      // Es nuestro gesto: que el reproductor no lo tome por "pantalla completa".
      event.preventDefault();
      event.stopImmediatePropagation();

      const src = [video.currentSrc, video.src].find((s) => /^https?:\/\//i.test(s));
      send({ type: 'gesture', ...(src ? { src } : {}), ...(video.mediaKeys ? { eme: true } : {}) });
    };

    // El aviso se pinta en el frame principal, que es el que se ve entero.
    const toaster = window.top === window
      ? createToaster((jobId) => send({ type: 'gesture-cancel', jobId }))
      : undefined;

    const onMessage = (message: BackgroundMessage): void => {
      if (message?.type === 'toast') {
        toaster?.show(message.toast);
        return;
      }
      if (message?.type !== 'rescan') return;
      // El background vació la pestaña (cambio de URL): se vuelve a declarar todo.
      forgetSent();
      schedule();
    };

    document.addEventListener('encrypted', onEncrypted, true);
    document.addEventListener('loadedmetadata', schedule, true);
    document.addEventListener('dblclick', onDoubleClick, true);
    browser.runtime.onMessage.addListener(onMessage);

    // Si no se pueden leer los ajustes se observa igualmente: quien decide de
    // verdad es el background, que apagado descarta todo lo que le llegue.
    const apply = (settings: { enabled: boolean; gesture: boolean }): void => {
      gesture = settings.gesture;
      if (settings.enabled) start();
      else stop();
    };
    readSettings().then(apply, () => start());
    const unwatch = watchSettings(apply);

    ctx.onInvalidated(() => {
      stop();
      unwatch();
      document.removeEventListener('encrypted', onEncrypted, true);
      document.removeEventListener('loadedmetadata', schedule, true);
      document.removeEventListener('dblclick', onDoubleClick, true);
      toaster?.destroy();
    });
  },
});
