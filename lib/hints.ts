import type { PageReport, TabState } from './types';

/** Dirección pública del proyecto: de ahí se descarga el ayudante local. */
export const PROJECT_URL = 'https://github.com/naelserin1/offloader';

/** Qué hacer cuando falta el ayudante. Lo dicen el popup, el panel de seguridad y el error de una descarga. */
export const HELPER_MISSING_HINT = `Descárgalo de ${PROJECT_URL.replace('https://', '')}, ejecuta host/install.sh y vuelve a abrir Offloader.`;

/** Qué falta para bajar un vídeo cifrado con AES-128 cuando el ayudante no puede descifrar. */
export const CRYPTO_HINT =
  'Va cifrado con AES-128 y al ayudante le falta el módulo para descifrarlo. Instálalo con: sudo pacman -S python-pycryptodomex';

/** YouTube sin motor de JavaScript: funciona, pero yt-dlp avisa de que puede ofrecer menos. */
export const JS_RUNTIME_HINT =
  'Sin un motor de JavaScript, YouTube puede ofrecer menos calidades o fallar. Para evitarlo: sudo pacman -S deno yt-dlp-ejs';

export interface Hint {
  kind: 'permission' | 'unreadable' | 'reload' | 'play';
  text: string;
}

/** Qué decirle al usuario cuando la lista de vídeos está vacía. */
export function emptyHint(state: TabState, page: PageReport | undefined): Hint {
  if (page && !page.hasPermission) {
    return {
      kind: 'permission',
      text: 'Offloader no tiene permiso para leer las páginas que visitas. Sin él no puede ver los vídeos.',
    };
  }
  if (page?.error) {
    return {
      kind: 'unreadable',
      text: 'Offloader no puede leer esta página. Las páginas internas del navegador y algunas protegidas no se dejan.',
    };
  }

  const inPage = page?.frames.reduce((n, f) => n + f.videos.length, 0) ?? 0;
  const declared = Object.values(state.frames).reduce((n, f) => n + f.videoCount, 0);
  if (inPage + declared > 0) {
    return {
      kind: 'reload',
      text: 'Hay un vídeo en esta página, pero Offloader no vio de dónde se carga. Recarga la página (F5) y dale a reproducir.',
    };
  }
  return {
    kind: 'play',
    text: 'No hay vídeos detectados en esta pestaña. Dale a reproducir unos segundos; si la pestaña ya estaba abierta cuando cargaste Offloader, recárgala antes (F5).',
  };
}
