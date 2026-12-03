import { HELPER_MISSING_HINT } from '../hints';
import type { HelperStatus } from '../types';
import { siteOf } from './origin';

/**
 * Lo que el popup enseña en su panel de seguridad. Cada sello refleja un estado
 * real (lo que responde el ayudante, el interruptor, la página): no es decoración.
 */
export interface Seal {
  id: 'power' | 'isolation' | 'session' | 'scope' | 'drm' | 'privacy';
  /** Dos o tres palabras, para el sello. */
  label: string;
  state: 'ok' | 'warn' | 'off';
  /** Una frase que explica qué significa y, si hace falta, qué hacer. */
  detail: string;
}

export interface PostureInput {
  enabled: boolean;
  /** `undefined` mientras el ayudante no ha respondido. */
  helper: HelperStatus | undefined;
  pageUrl: string;
}

export function securityPosture({ enabled, helper, pageUrl }: PostureInput): Seal[] {
  if (!enabled) {
    return [
      {
        id: 'power',
        label: 'Apagado',
        state: 'off',
        detail: 'Offloader no observa ninguna página ni guarda nada. Lo que había visto se ha borrado.',
      },
    ];
  }

  const seals: Seal[] = [];

  if (!helper) {
    seals.push({ id: 'isolation', label: 'Comprobando…', state: 'off', detail: 'Preguntando al ayudante local.' });
  } else if (!helper.available) {
    seals.push({
      id: 'isolation',
      label: 'Sin ayudante',
      state: 'off',
      detail: `El ayudante local no está instalado: no se puede descargar. ${HELPER_MISSING_HINT}`,
    });
  } else if (helper.sandbox) {
    seals.push({
      id: 'isolation',
      label: 'Aislado',
      state: 'ok',
      detail: `yt-dlp y ffmpeg corren en un sandbox: no ven tu carpeta personal y solo pueden escribir en ${helper.outDir ?? 'la carpeta de destino'}.`,
    });
  } else {
    seals.push({
      id: 'isolation',
      label: 'Sin aislar',
      state: 'warn',
      detail: 'yt-dlp y ffmpeg corren con todos tus permisos. Para aislarlos instala bubblewrap: sudo pacman -S bubblewrap',
    });
  }

  if (helper?.available) {
    seals.push(
      helper.cookiesInMemory
        ? {
            id: 'session',
            label: 'Sesión en memoria',
            state: 'ok',
            detail: 'Tus cookies solo se pasan al ayudante al descargar, viven en memoria y se borran antes de que la descarga se dé por terminada.',
          }
        : {
            id: 'session',
            label: 'Sesión en temporal',
            state: 'warn',
            detail: 'Tus cookies se guardan en un archivo temporal privado mientras dura la descarga y se borran al acabar. No hay carpeta de memoria del usuario disponible.',
          },
    );
  }

  const site = siteOf(pageUrl);
  seals.push({
    id: 'scope',
    label: 'Sesión acotada',
    state: 'ok',
    detail: site
      ? `Al descargar desde esta página solo se usa tu sesión de ${site}. A otros sitios solo se les mandan las cookies que ellos mismos permiten entre sitios.`
      : 'Solo se usa la sesión del sitio que estás viendo. A otros sitios solo se les mandan las cookies que ellos mismos permiten entre sitios.',
  });

  seals.push({
    id: 'drm',
    label: 'Respeta el DRM',
    state: 'ok',
    detail: 'El vídeo protegido con Widevine, PlayReady o FairPlay se detecta y se avisa; no se intenta descargar.',
  });

  seals.push({
    id: 'privacy',
    label: 'Sin telemetría',
    state: 'ok',
    detail: 'Sin servidores: lo necesario para descargar solo va al ayudante de tu equipo. No funciona en ventanas privadas, y lo visto se borra al cerrar la pestaña o al apagar.',
  });

  return seals;
}
