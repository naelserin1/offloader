import { browser, type Browser } from 'wxt/browser';
import type { HelperStatus, HostEvent, HostRequest } from '../types';

/** Cómo acaba una petición sobre la carpeta de destino: lo que dice el ayudante, o que se perdió. */
export type FolderReply = Extract<HostEvent, { type: 'folder' }> | { type: 'lost'; reason: string };

export const HOST_NAME = 'com.offloader.host';

const PING_TIMEOUT_MS = 6000;
/** Sin descargas en marcha, el puerto se suelta para que el ayudante termine. */
const IDLE_RELEASE_MS = 3000;

/**
 * Conexión con el ayudante local. El puerto vive solo en memoria: si el
 * background se descarga, el puerto se cierra y el ayudante cancela lo que
 * tuviera a medias. Mientras llegan eventos de progreso, el background no se
 * descarga.
 */
export class NativeLink {
  private port: Browser.runtime.Port | undefined;
  private pings: Array<(status: HelperStatus) => void> = [];
  /** Peticiones sobre la carpeta de destino que esperan respuesta, por su identificador. */
  private folders = new Map<string, (reply: FolderReply) => void>();
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onEvent: (event: HostEvent) => void,
    /** El ayudante se cerró o no existe. `reason` es el motivo que da el navegador. */
    private readonly onLost: (reason: string) => void,
  ) {}

  private open(): Browser.runtime.Port {
    if (this.port) return this.port;
    const port = browser.runtime.connectNative(HOST_NAME);
    this.port = port;

    port.onMessage.addListener((message: HostEvent) => {
      if (message?.type === 'pong') {
        const status: HelperStatus = {
          available: true,
          version: message.version,
          platform: message.platform,
          features: Array.isArray(message.features) ? message.features.filter((f) => typeof f === 'string') : [],
          ytDlp: message.ytDlp,
          ffmpeg: message.ffmpeg,
          crypto: message.crypto,
          sandbox: message.sandbox,
          cookiesInMemory: message.cookiesInMemory,
          jsRuntime: message.jsRuntime,
          outDir: message.outDir,
          ...(Array.isArray(message.recentDirs)
            ? { recentDirs: message.recentDirs.filter((d) => typeof d === 'string') }
            : {}),
          ...(typeof message.freeBytes === 'number' ? { freeBytes: message.freeBytes } : {}),
          ...(typeof message.picker === 'boolean' ? { picker: message.picker } : {}),
          ...(typeof message.problem === 'string' && message.problem ? { problem: message.problem } : {}),
        };
        for (const resolve of this.pings.splice(0)) resolve(status);
        return;
      }
      if (message?.type === 'folder') {
        this.folders.get(message.id)?.(message);
        return;
      }
      // El diálogo de carpetas sigue abierto: basta con que el mensaje llegue para seguir despiertos.
      if (message?.type === 'waiting') return;
      this.onEvent(message);
    });

    port.onDisconnect.addListener((closed) => {
      // Firefox deja el motivo en el puerto; Chromium en runtime.lastError.
      const reason =
        (closed as { error?: { message?: string } }).error?.message ??
        browser.runtime.lastError?.message ??
        'El ayudante se cerró';
      if (this.port === port) this.port = undefined;
      for (const resolve of this.pings.splice(0)) resolve({ available: false, error: reason });
      for (const resolve of [...this.folders.values()]) resolve({ type: 'lost', reason });
      this.onLost(reason);
    });
    return port;
  }

  /** Pregunta al ayudante si está y qué versiones tiene. Nunca rechaza. */
  status(): Promise<HelperStatus> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (status: HelperStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pings = this.pings.filter((p) => p !== finish);
        resolve(status);
      };
      const timer = setTimeout(() => finish({ available: false, error: 'El ayudante no responde' }), PING_TIMEOUT_MS);
      this.pings.push(finish);
      // Hay trabajo nuevo: que un cierre por inactividad ya programado no corte el puerto a medias.
      clearTimeout(this.releaseTimer);
      try {
        this.open().postMessage({ type: 'ping' } satisfies HostRequest);
      } catch (err) {
        finish({ available: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  post(message: HostRequest): void {
    clearTimeout(this.releaseTimer);
    this.open().postMessage(message);
  }

  /**
   * Pide al ayudante que cambie de carpeta (`path`) o que abra el diálogo del
   * sistema (sin `path`), y espera su respuesta. Nunca rechaza. El diálogo puede
   * estar abierto minutos: mientras tanto el puerto no se suelta.
   */
  askFolder(path: string | undefined, timeoutMs: number): Promise<FolderReply> {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const finish = (reply: FolderReply) => {
        if (!this.folders.delete(id)) return;
        clearTimeout(timer);
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ type: 'lost', reason: 'El ayudante no responde' }), timeoutMs);
      this.folders.set(id, finish);
      try {
        this.post(path === undefined ? { type: 'pick-folder', id } : { type: 'set-folder', id, path });
      } catch (err) {
        finish({ type: 'lost', reason: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  /** Suelta el puerto al poco rato si no hay nada en marcha. */
  releaseWhenIdle(hasActive: () => Promise<boolean>): void {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      void hasActive().then((active) => {
        // Con una pregunta pendiente tampoco se cierra: su respuesta se perdería.
        if (active || !this.port || this.pings.length > 0 || this.folders.size > 0) return;
        const port = this.port;
        this.port = undefined;
        port.disconnect();
      });
    }, IDLE_RELEASE_MS);
  }
}
