/** Reproductores de terceros que los cursos incrustan en un iframe. */
export interface EmbedProvider {
  id: string;
  label: string;
  test: RegExp;
  /** El servicio solo sirve vídeo con DRM: se detecta para avisar, no para descargar. */
  drmOnly?: boolean;
}

const PROVIDERS: EmbedProvider[] = [
  { id: 'vimeo', label: 'Vimeo', test: /^https?:\/\/player\.vimeo\.com\/video\/\d+/ },
  {
    id: 'youtube',
    label: 'YouTube',
    test: /^https?:\/\/(www\.)?youtube(-nocookie)?\.com\/embed\/[\w-]{6,}/,
  },
  {
    id: 'bunny',
    label: 'Bunny Stream',
    test: /^https?:\/\/(iframe|player)\.mediadelivery\.net\/(embed|play)\//,
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare Stream',
    test: /^https?:\/\/(iframe\.videodelivery\.net|iframe\.cloudflarestream\.com|customer-[\w-]+\.cloudflarestream\.com)\/[\w-]+/,
  },
  {
    id: 'wistia',
    label: 'Wistia',
    test: /^https?:\/\/fast\.wistia\.(net|com)\/embed\/(iframe|medias)\//,
  },
  { id: 'loom', label: 'Loom', test: /^https?:\/\/(www\.)?loom\.com\/embed\// },
  {
    id: 'gdrive',
    label: 'Google Drive',
    test: /^https?:\/\/drive\.google\.com\/file\/d\/[\w-]+\/preview/,
  },
  {
    id: 'dailymotion',
    label: 'Dailymotion',
    test: /^https?:\/\/(www\.)?dailymotion\.com\/embed\/video\//,
  },
  { id: 'vidyard', label: 'Vidyard', test: /^https?:\/\/play\.vidyard\.com\/[\w-]+/ },
  { id: 'kinescope', label: 'Kinescope', test: /^https?:\/\/kinescope\.io\/embed\// },
  {
    id: 'vdocipher',
    label: 'VdoCipher',
    test: /^https?:\/\/player\.vdocipher\.com\//,
    drmOnly: true,
  },
];

export function matchEmbed(url: string): EmbedProvider | null {
  return PROVIDERS.find((p) => p.test.test(url)) ?? null;
}

export function providerById(id: string | undefined): EmbedProvider | null {
  return PROVIDERS.find((p) => p.id === id) ?? null;
}
