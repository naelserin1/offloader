import { supports } from '../download/options';
import { helperMissingHint } from '../hints';
import type { HelperStatus, Os } from '../types';
import { siteOf } from './origin';

/**
 * Lo que el popup enseña en su panel de seguridad. Cada sello refleja un estado
 * real (lo que responde el ayudante, el interruptor, la página): no es decoración.
 */
export interface Seal {
  id: 'power' | 'isolation' | 'session' | 'scope' | 'drm' | 'privacy';
  /** Dos o tres palabras, para el sello. */
  label: string;
  /**
   * `warn` es algo que el usuario puede arreglar. `info` es un límite del
   * sistema en el que está: se dice, pero no hay nada que hacer.
   */
  state: 'ok' | 'warn' | 'info' | 'off';
  /** Una frase que explica qué significa y, si hace falta, qué hacer. */
  detail: string;
}

export interface PostureInput {
  enabled: boolean;
  /** `undefined` mientras el ayudante no ha respondido. */
  helper: HelperStatus | undefined;
  pageUrl: string;
  /** Sistema del navegador, para decir cómo se instala lo que falte. */
  os?: Os;
}

const SYSTEM_NAME: Record<Os, string> = { linux: 'Linux', mac: 'macOS', win: 'Windows', other: 'este sistema' };

export function securityPosture({ enabled, helper, pageUrl, os = 'linux' }: PostureInput): Seal[] {
  // Un ayudante anterior a la 0.2 no dice su sistema; solo existía para Linux.
  const helperOs: Os = helper?.platform ?? 'linux';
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
      detail: `El ayudante local no está instalado: no se puede descargar. ${helperMissingHint(os)}`,
    });
  } else if (helper.sandbox) {
    seals.push({
      id: 'isolation',
      label: 'Aislado',
      state: 'ok',
      // Desde la 0.3 trabajan en una carpeta aparte dentro del destino: ni siquiera ven lo que ya hay en él.
      detail: supports(helper, 'folder')
        ? `yt-dlp, ffmpeg y la descarga de documentos corren en un sandbox: no ven tu carpeta personal ni lo que ya tienes en ${helper.outDir ?? 'la carpeta de destino'}; solo escriben en la zona de trabajo de cada descarga.`
        : `yt-dlp y ffmpeg corren en un sandbox: no ven tu carpeta personal y solo pueden escribir en ${helper.outDir ?? 'la carpeta de destino'}.`,
    });
  } else if (helperOs === 'linux') {
    seals.push({
      id: 'isolation',
      label: 'Sin aislar',
      state: 'warn',
      detail:
        'yt-dlp y ffmpeg corren con todos tus permisos. Para aislarlos instala bubblewrap con el gestor de paquetes de tu sistema (en Arch: sudo pacman -S bubblewrap; en Debian o Ubuntu: sudo apt install bubblewrap).',
    });
  } else {
    seals.push({
      id: 'isolation',
      label: 'Sin aislar',
      state: 'info',
      detail: `En ${SYSTEM_NAME[helperOs]} yt-dlp y ffmpeg corren con los permisos de tu usuario: el aislamiento solo existe en Linux.`,
    });
  }

  if (helper?.available) {
    if (helper.cookiesInMemory) {
      seals.push({
        id: 'session',
        label: 'Sesión en memoria',
        state: 'ok',
        detail: 'Tus cookies solo se pasan al ayudante al descargar, viven en memoria y se borran antes de que la descarga se dé por terminada.',
      });
    } else if (helperOs === 'linux') {
      seals.push({
        id: 'session',
        label: 'Sesión en temporal',
        state: 'warn',
        detail: 'Tus cookies se guardan en un archivo temporal privado mientras dura la descarga y se borran al acabar. No hay carpeta de memoria del usuario disponible.',
      });
    } else {
      seals.push({
        id: 'session',
        label: 'Sesión en temporal',
        state: 'info',
        detail: `Tus cookies se guardan en un archivo privado de la carpeta temporal de tu usuario mientras dura la descarga y se borran antes de darla por terminada. En ${SYSTEM_NAME[helperOs]} no hay una carpeta en memoria para eso.`,
      });
    }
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
