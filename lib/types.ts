/** Tipos compartidos entre content script, background y popup. */

export type StreamKind = 'hls' | 'dash' | 'direct';
/**
 * `embed`: iframe de un reproductor de terceros. `page`: la propia página, que yt-dlp sabe leer.
 * `doc`: una presentación o un documento (PDF, PowerPoint…), que se guarda tal cual.
 */
export type CandidateKind = StreamKind | 'embed' | 'page' | 'doc';

/** Formatos de documento que se pueden guardar. Ninguno ejecuta nada al abrirse (sin macros). */
export type DocFormat =
  | 'pdf'
  | 'ppt'
  | 'pptx'
  | 'pps'
  | 'ppsx'
  | 'odp'
  | 'key'
  | 'doc'
  | 'docx'
  | 'odt'
  | 'xls'
  | 'xlsx'
  | 'ods';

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
  /** Idiomas de las pistas de audio ("es", "en"), cuando el manifiesto trae más de una. */
  audioLangs?: string[];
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
  /** Solo `doc`: qué tipo de archivo es. */
  format?: DocFormat;
  /** Solo `doc`: cómo lo llama el sitio (nombre del archivo o texto del enlace). Lo escribe la página. */
  label?: string;
  /** Solo `doc`: varios candidatos con el mismo grupo son el mismo documento en distintos formatos. */
  group?: string;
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
      /** Enlaces y visores de documentos que hay en el frame. */
      docs?: DocLink[];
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

/** Un documento que un frame declara: un enlace, o lo que enseña un visor incrustado. */
export interface DocLink {
  url: string;
  /** Texto del enlace o nombre de archivo que propone la página. */
  label?: string;
}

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

/** Qué se guarda: el vídeo entero o solo su audio. */
export type DownloadMode = 'video' | 'audio';
export type AudioFormat = 'mp3' | 'm4a' | 'opus';
export type VideoContainer = 'mp4' | 'mkv';
/** Sistema en el que corre el navegador (o el ayudante): de él dependen rutas e instrucciones. */
export type Os = 'linux' | 'mac' | 'win' | 'other';
/** Lo que un ayudante puede anunciar que sabe hacer además de bajar vídeo. */
export type HelperFeature = 'audio' | 'container' | 'subtitles' | 'folder' | 'documents' | 'audiolang' | 'queue';

/** `queued`: aceptada por el ayudante, esperando a que acabe otra. */
export type JobStatus = 'starting' | 'queued' | 'downloading' | 'processing' | 'done' | 'error' | 'cancelled';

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
  /** Solo se guarda el audio. */
  mode?: 'audio';
  /** Es un documento de este tipo, no un vídeo. */
  format?: DocFormat;
}

/** Dónde guarda el ayudante lo que se descarga. */
export interface FolderState {
  outDir: string;
  /** Carpetas usadas antes, de la más reciente a la más antigua. */
  recentDirs: string[];
  /** Bytes libres en el disco de esa carpeta, o `null` si no se sabe. */
  freeBytes: number | null;
}

/** Lo que responde el ayudante local a un `ping`. */
export interface HelperStatus {
  available: boolean;
  version?: string;
  /** Sistema del ayudante. Uno anterior a la 0.2 no lo dice (y solo existía para Linux). */
  platform?: Os;
  /** Lo que sabe hacer además de bajar vídeo. Uno antiguo no anuncia nada. */
  features?: string[];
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
  /** Carpetas de destino usadas antes. Desde la 0.3. */
  recentDirs?: string[];
  /** Bytes libres en el disco de la carpeta de destino. Desde la 0.3. */
  freeBytes?: number | null;
  /** Puede abrir el diálogo de carpetas del sistema. Si no, la ruta se escribe. */
  picker?: boolean;
  /** Responde, pero algo le impide descargar y sabe explicarlo (yt-dlp instalado donde no puede usarlo). */
  problem?: string;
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
      /** Lo que sigue solo se manda si el ayudante lo anuncia en `features`. */
      mode?: DownloadMode;
      audioFormat?: AudioFormat;
      container?: VideoContainer;
      /** Idiomas de los subtítulos a incrustar. */
      subtitles?: string[];
      /** Idiomas preferidos para la pista de audio, por orden. */
      audioLangs?: string[];
      /** No es un vídeo: es un documento de este tipo, y se guarda tal cual. */
      document?: { format: DocFormat };
      /** Si ya hay tres en marcha, que espere su turno en vez de rechazarse. */
      queue?: boolean;
      headers: { referer?: string; origin?: string; userAgent?: string };
      cookies: HostCookie[];
    }
  | { type: 'cancel'; id: string }
  /** Enseñar un archivo descargado, o una de las carpetas de destino. */
  | { type: 'reveal'; path: string }
  /** Pasar a guardar en esta carpeta. Responde con un evento `folder`. */
  | { type: 'set-folder'; id: string; path: string }
  /** Abrir el diálogo de carpetas del sistema. Responde con `folder` cuando el usuario elige o cancela. */
  | { type: 'pick-folder'; id: string };

/** Mensajes ayudante → extensión. */
export type HostEvent =
  | {
      type: 'pong';
      version: string;
      platform?: Os;
      features?: string[];
      ytDlp: string | null;
      ffmpeg: boolean;
      crypto?: boolean;
      sandbox?: boolean;
      cookiesInMemory?: boolean;
      jsRuntime?: string | null;
      outDir: string;
      recentDirs?: string[];
      freeBytes?: number | null;
      picker?: boolean;
      /** Algo que impide descargar y que el ayudante sabe explicar. */
      problem?: string;
    }
  | {
      type: 'progress';
      id: string;
      stage: 'queued' | 'downloading' | 'processing';
      percent?: number | null;
      speed?: number | null;
      eta?: number | null;
      totalBytes?: number | null;
    }
  | { type: 'done'; id: string; path: string; size: number }
  | { type: 'cancelled'; id: string }
  | { type: 'error'; id?: string; message: string }
  /** Respuesta a `set-folder` y `pick-folder`: cómo queda la carpeta de destino. */
  | {
      type: 'folder';
      id: string;
      ok: boolean;
      /** El usuario cerró el diálogo sin elegir. */
      cancelled?: boolean;
      error?: string;
      outDir: string;
      recentDirs?: string[];
      freeBytes?: number | null;
    }
  /** El diálogo de carpetas sigue abierto. Solo sirve para que el background no se duerma. */
  | { type: 'waiting'; id: string };

/** Peticiones del popup al background. */
export type PopupRequest =
  | { type: 'helper-status' }
  | {
      type: 'download';
      tabId: number;
      candidateId: string;
      name: string;
      maxHeight?: number;
      /** Sin decirlo, vídeo. */
      mode?: DownloadMode;
      /** Idioma de la pista de audio, de los que ofrece el vídeo. Sin decirlo, el de las opciones. */
      audioLang?: string;
      /** Usar las cookies del usuario. Si no se dice, decide el tipo de candidato. */
      useSession?: boolean;
    }
  /** Varios documentos de una vez. Los nombres salen de cada documento; van a la cola del ayudante. */
  | { type: 'download-docs'; tabId: number; candidateIds: string[] }
  /**
   * Probar con la dirección de la pestaña, sin candidato: la URL la pone el
   * background. Sin calidad ni modo, valen los de las opciones.
   */
  | { type: 'download-page'; tabId: number; name: string; maxHeight?: number; mode?: DownloadMode; useSession?: boolean }
  | { type: 'cancel'; jobId: string }
  | { type: 'reveal'; jobId: string }
  | { type: 'clear-finished' }
  /** Elegir la carpeta de destino con el diálogo del sistema (lo abre el ayudante). */
  | { type: 'pick-folder' }
  /** Pasar a guardar en esta carpeta: una ruta escrita o una de las anteriores. */
  | { type: 'set-folder'; path: string }
  /** Abrir la carpeta de destino (o una de las anteriores) en el gestor de archivos. */
  | { type: 'open-folder'; path?: string };

export type PopupResponse =
  | {
      ok: true;
      helper?: HelperStatus;
      jobId?: string;
      /** Cuántas descargas se aceptaron (`download-docs`). */
      started?: number;
      /** Cómo queda la carpeta de destino (`pick-folder`, `set-folder`). */
      folder?: FolderState;
      /** El usuario cerró el diálogo de carpetas sin elegir. */
      cancelled?: boolean;
    }
  | { ok: false; error: string };
