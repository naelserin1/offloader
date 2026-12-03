/**
 * Páginas cuya propia dirección sirve para descargar: `yt-dlp` tiene un
 * extractor para ellas. En estas páginas no se usa lo que se ve en la red (son
 * trozos sueltos que no sirven); se le pasa a `yt-dlp` la URL de la página.
 */
export interface PageProvider {
  id: string;
  label: string;
  test: RegExp;
  /**
   * Usar la sesión del usuario por defecto. En plataformas públicas no: el
   * vídeo se baja igual sin ella, y usar tu cuenta con una herramienta
   * automática puede hacer que la plataforma la limite.
   */
  session: boolean;
  /** `yt-dlp` saca más calidades si tiene un motor de JavaScript. */
  wantsJsRuntime?: boolean;
}

const PROVIDERS: PageProvider[] = [
  {
    id: 'youtube',
    label: 'YouTube',
    test: /^https?:\/\/(?:(?:www|m|music)\.)?youtube\.com\/(?:watch\?(?:.*&)?v=[\w-]{6,}|shorts\/[\w-]{6,}|live\/[\w-]{6,})|^https?:\/\/youtu\.be\/[\w-]{6,}/,
    session: false,
    wantsJsRuntime: true,
  },
  {
    id: 'vimeo',
    label: 'Vimeo',
    test: /^https?:\/\/(?:www\.)?vimeo\.com\/(?:\d+|channels\/[\w-]+\/\d+|showcase\/\d+\/video\/\d+|groups\/[\w-]+\/videos\/\d+)/,
    session: false,
  },
  { id: 'loom', label: 'Loom', test: /^https?:\/\/(?:www\.)?loom\.com\/share\/[\w-]+/, session: false },
  {
    id: 'zoom',
    label: 'Zoom',
    test: /^https?:\/\/(?:[\w-]+\.)?zoom\.us\/rec\/(?:play|share)\/[\w.-]+/,
    session: true,
  },
  {
    id: 'gdrive',
    label: 'Google Drive',
    test: /^https?:\/\/drive\.google\.com\/file\/d\/[\w-]+/,
    session: true,
  },
  {
    id: 'twitch',
    label: 'Twitch',
    test: /^https?:\/\/(?:www\.)?twitch\.tv\/(?:videos\/\d+|[\w-]+\/clip\/[\w-]+)|^https?:\/\/clips\.twitch\.tv\/[\w-]+/,
    session: false,
  },
  {
    id: 'x',
    label: 'X',
    test: /^https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/\w+\/status\/\d+/,
    session: false,
  },
  {
    id: 'instagram',
    label: 'Instagram',
    test: /^https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|reels|tv)\/[\w-]+/,
    session: false,
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    test: /^https?:\/\/(?:www\.)?tiktok\.com\/@[\w.-]+\/video\/\d+/,
    session: false,
  },
  {
    id: 'dailymotion',
    label: 'Dailymotion',
    test: /^https?:\/\/(?:www\.)?dailymotion\.com\/video\/\w+/,
    session: false,
  },
  {
    id: 'facebook',
    label: 'Facebook',
    test: /^https?:\/\/(?:(?:www|m|web)\.)?facebook\.com\/(?:watch\/?\?(?:.*&)?v=\d+|[\w.-]+\/videos\/\d+|reel\/\d+)|^https?:\/\/fb\.watch\/[\w-]+/,
    session: false,
  },
  {
    id: 'reddit',
    label: 'Reddit',
    test: /^https?:\/\/(?:(?:www|old|new)\.)?reddit\.com\/r\/\w+\/comments\/\w+/,
    session: false,
  },
];

export function matchPage(url: string): PageProvider | null {
  return PROVIDERS.find((p) => p.test.test(url)) ?? null;
}

export function pageProviderById(id: string | undefined): PageProvider | null {
  return PROVIDERS.find((p) => p.id === id) ?? null;
}
