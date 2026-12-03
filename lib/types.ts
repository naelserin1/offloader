/** Tipos compartidos entre content script, background y popup. */

export type StreamKind = 'hls' | 'dash' | 'direct';
/** `embed`: iframe de un reproductor de terceros. `page`: la propia página, que yt-dlp sabe leer. */
export type CandidateKind = StreamKind | 'embed' | 'page';

export type DrmSystem = 'widevine' | 'playready' | 'fairplay' | 'clearkey' | 'unknown';

export interface Variant {
  width?: number;
  height?: number;
  /** Bits por segundo. */
  bandwidth?: number;
}

/** Lo que se saca de leer un manifiesto HLS o DASH. */
export interface ManifestInfo {
  /** Solo HLS: lista maestra (con variantes) o lista de segmentos suelta. */
  playlistType?: 'master' | 'media';
  variants: Variant[];
  /** Solo HLS maestro: listas hijas (variantes, audio) como origen + ruta, sin query. */
  children: string[];
  drm: DrmSystem[];
  /** Cifrado estándar sin DRM. `yt-dlp`/`ffmpeg` lo manejan. */
  encryption?: 'aes-128' | 'sample-aes';
}

/** Cabeceras de la petición original que hacen falta para repetirla. Nunca cookies. */
export interface RequestHeaders {
  referer?: string;
  origin?: string;
}

export interface Candidate {
  /** Clave de deduplicación: tipo + URL sin fragmento. */
  id: string;
  kind: CandidateKind;
  url: string;
  frameId: number;
  /** De dónde salió: visto en la red, declarado en el DOM, o la URL de la propia pestaña. */
  source: 'network' | 'dom' | 'page';
  contentType?: string;
  /** Bytes totales, si el servidor los dijo. */
  size?: number;
  headers?: RequestHeaders;
  /** Solo `embed` y `page`: identificador del reproductor o de la plataforma (vimeo, youtube…). */
  provider?: string;
  /** Presente cuando el manifiesto se pudo leer. */
  manifest?: ManifestInfo;
  /** Por qué no se pudo leer el manifiesto (p. ej. "HTTP 403"). */
  inspectError?: string;
  detectedAt: number;
}

/** Resumen de los `<video>` de un frame. */
export interface FrameScan {
  videoCount: number;
  /** Con `src` blob: (reproducción por MSE). */
  mseCount: number;
  /** Con MediaKeys asignadas (EME en uso). */
  emeCount: number;
}

/**
 * Un grupo de peticiones parecidas vistas en la pestaña. Solo host, tipo y
 * extensión: nunca rutas ni queries. Sirve para entender una página en la que
 * no se detecta nada.
 */
export interface SeenRequest {
  host: string;
  /** Tipo de recurso según webRequest: media, xmlhttprequest… */
  type: string;
  contentType: string;
  ext: string;
  count: number;
}

export interface TabState {
  pageUrl: string;
  candidates: Candidate[];
  /** Sistemas DRM vistos en la reproducción (evento `encrypted`, MediaKeys). */
  drmSignals: DrmSystem[];
  /** Por `frameId`. */
  frames: Record<string, FrameScan>;
  /** Grupos de peticiones más frecuentes, de mayor a menor. */
  seen: SeenRequest[];
  /** Total de peticiones contadas, estén o no en `seen`. */
  seenTotal: number;
}

/** Lo que devuelve la inspección bajo demanda de un frame (lib/detect/deepscan.ts). */
export interface FrameReport {
  host: string;
  top: boolean;
  /** El content script está cargado en este frame. */
  contentScript: boolean;
  videos: Array<{
    source: 'http' | 'blob' | 'stream' | 'none';
    eme: boolean;
    width: number;
    height: number;
    /** Segundos, o `null` si no se sabe o es un directo. */
    duration: number | null;
    inShadow: boolean;
  }>;
  /** Hosts de los iframes http(s) que cuelgan de este frame. */
  iframeHosts: string[];
  /** Títulos de la página, para proponer el nombre del archivo. */
  title: PageTitle;
}

export interface PageTitle {
  /** Texto del `<h1>` si hay exactamente uno. */
  h1: string;
  /** `og:title`. */
  og: string;
  /** `document.title`. */
  doc: string;
}

/** Resultado de inspeccionar todos los frames de una pestaña. */
export interface PageReport {
  /** La extensión tiene permiso para todos los sitios. */
  hasPermission: boolean;
  frames: FrameReport[];
  /** Por qué no se pudo inspeccionar (página privilegiada, sin permiso…). */
  error?: string;
}

/** Mensajes content script → background. */
export type ContentMessage =
  | {
      type: 'scan';
      scan: FrameScan;
      /** `src` http(s) de los `<video>` del frame. */
      videos: string[];
      /** `src` de iframes que son reproductores conocidos. */
      embeds: string[];
    }
  | { type: 'drm'; systems: DrmSystem[] }
  /**
   * El usuario hizo Alt + doble clic sobre un vídeo de este frame. No lleva
   * ninguna URL que descargar: qué se baja lo decide el background con lo que
   * ha visto. `src` es solo una pista para elegir entre sus candidatos.
   */
  | { type: 'gesture'; src?: string; eme?: boolean }
  /** Cancelar, desde el aviso de la página, una descarga lanzada con el gesto. */
  | { type: 'gesture-cancel'; jobId: string };

/** Lo que enseña el aviso de la página. */
export interface ToastState {
  /** Avisos con el mismo `id` se sustituyen entre sí. */
  id: string;
  state: 'starting' | 'downloading' | 'processing' | 'done' | 'error' | 'cancelled' | 'info';
  title: string;
  text: string;
  /** 0–100 mientras descarga. */
  percent?: number;
  /** Descarga a la que se refiere, si se puede cancelar. */
  jobId?: string;
}

/** Mensajes background → content script. */
export type BackgroundMessage = { type: 'rescan' } | { type: 'toast'; toast: ToastState };

// --- Descargas ---------------------------------------------------------------

export type JobStatus = 'starting' | 'downloading' | 'processing' | 'done' | 'error' | 'cancelled';

/** Una descarga, en curso o terminada. Nunca guarda cookies ni cabeceras. */
export interface DownloadJob {
  id: string;
  tabId: number;
  /** Nombre que pidió el usuario, sin extensión. */
  name: string;
  kind: CandidateKind;
  status: JobStatus;
  percent?: number;
  /** Bytes por segundo. */
  speed?: number;
  /** Segundos que faltan. */
  eta?: number;
  totalBytes?: number;
  /** Ruta final del archivo, cuando termina bien. */
  path?: string;
  size?: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  /** Lanzada con Alt + doble clic: su progreso se enseña en la propia página. */
  viaGesture?: boolean;
  /** Candidato del que salió, para no lanzar dos veces el mismo con el gesto. */
  candidateId?: string;
}

/** Lo que responde el ayudante local a un `ping`. */
export interface HelperStatus {
  available: boolean;
  version?: string;
  ytDlp?: string | null;
  ffmpeg?: boolean;
  /** yt-dlp puede descifrar HLS con AES-128 (tiene pycryptodomex). */
  crypto?: boolean;
  /** Motor de JavaScript que yt-dlp puede usar (deno, node…), o `null` si no hay. Mejora YouTube. */
  jsRuntime?: string | null;
  /** yt-dlp y ffmpeg corren aislados: sin ver la carpeta personal, escribiendo solo en el destino. */
  sandbox?: boolean;
  /** Las cookies de una descarga se guardan en memoria, no en disco. */
  cookiesInMemory?: boolean;
  outDir?: string;
  /** Por qué no está disponible. */
  error?: string;
}

/** Cookie tal como se le pasa al ayudante. Solo viaja extensión → ayudante. */
export interface HostCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  hostOnly: boolean;
  expirationDate?: number;
}

/** Mensajes extensión → ayudante. */
export type HostRequest =
  | { type: 'ping' }
  | {
      type: 'download';
      id: string;
      url: string;
      name: string;
      maxHeight?: number;
      headers: { referer?: string; origin?: string; userAgent?: string };
      cookies: HostCookie[];
    }
  | { type: 'cancel'; id: string }
  | { type: 'reveal'; path: string };

/** Mensajes ayudante → extensión. */
export type HostEvent =
  | {
      type: 'pong';
      version: string;
      ytDlp: string | null;
      ffmpeg: boolean;
      crypto?: boolean;
      sandbox?: boolean;
      cookiesInMemory?: boolean;
      jsRuntime?: string | null;
      outDir: string;
    }
  | {
      type: 'progress';
      id: string;
      stage: 'downloading' | 'processing';
      percent?: number | null;
      speed?: number | null;
      eta?: number | null;
      totalBytes?: number | null;
    }
  | { type: 'done'; id: string; path: string; size: number }
  | { type: 'cancelled'; id: string }
  | { type: 'error'; id?: string; message: string };

/** Peticiones del popup al background. */
export type PopupRequest =
  | { type: 'helper-status' }
  | {
      type: 'download';
      tabId: number;
      candidateId: string;
      name: string;
      maxHeight?: number;
      /** Usar las cookies del usuario. Si no se dice, decide el tipo de candidato. */
      useSession?: boolean;
    }
  /** Probar con la dirección de la pestaña, sin candidato: la URL la pone el background. */
  | { type: 'download-page'; tabId: number; name: string; maxHeight?: number; useSession?: boolean }
  | { type: 'cancel'; jobId: string }
  | { type: 'reveal'; jobId: string }
  | { type: 'clear-finished' };

export type PopupResponse =
  | { ok: true; helper?: HelperStatus; jobId?: string }
  | { ok: false; error: string };
