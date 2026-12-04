import type { Os, PageReport, TabState } from './types';

/** Dirección pública del proyecto: de ahí se descarga el ayudante local. */
export const PROJECT_URL = 'https://github.com/naelserin1/offloader';

/**
 * Las instrucciones dependen del sistema: cada uno instala las cosas a su manera.
 * `os` es el del navegador (`runtime.getPlatformInfo`) o, si responde, el del ayudante.
 */
export function osFromPlatform(name: string | undefined): Os {
  return name === 'mac' || name === 'win' || name === 'linux' ? name : 'other';
}

/** Cómo se llama el instalador del ayudante en cada sistema. */
export function installerName(os: Os): string {
  return os === 'win' ? 'host\\install.bat' : 'host/install.sh';
}

/** Qué hacer cuando falta el ayudante. Lo dicen el popup, el panel de seguridad y el error de una descarga. */
export function helperMissingHint(os: Os): string {
  return `Descárgalo de ${PROJECT_URL.replace('https://', '')}, ejecuta ${installerName(os)} y vuelve a abrir Offloader.`;
}

/** Qué falta para bajar un vídeo cifrado con AES-128 cuando el ayudante no puede descifrar. */
export function cryptoHint(os: Os): string {
  const what = 'Va cifrado con AES-128 y a yt-dlp le falta el módulo para descifrarlo (pycryptodomex). ';
  if (os === 'win') return `${what}El yt-dlp.exe oficial ya lo trae: winget install yt-dlp.yt-dlp`;
  if (os === 'mac') return `${what}El yt-dlp de Homebrew ya lo trae: brew install yt-dlp`;
  return `${what}Instálalo con: sudo pacman -S python-pycryptodomex (Arch), sudo apt install python3-pycryptodome (Debian, Ubuntu) o sudo dnf install python3-pycryptodomex (Fedora)`;
}

/** YouTube sin motor de JavaScript: funciona, pero yt-dlp avisa de que puede ofrecer menos. */
export function jsRuntimeHint(os: Os): string {
  const what = 'Sin un motor de JavaScript, YouTube puede ofrecer menos calidades o fallar. Para evitarlo, instala Deno: ';
  if (os === 'win') return `${what}winget install DenoLand.Deno`;
  if (os === 'mac') return `${what}brew install deno`;
  return `${what}sudo pacman -S deno yt-dlp-ejs (Arch) o las instrucciones de deno.com en otras distribuciones`;
}

/** La tecla del gesto: en un Mac, Alt es la tecla Opción. */
export function gestureKey(os: Os): string {
  return os === 'mac' ? '⌥ Opción' : 'Alt';
}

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
