import type { DrmSystem, ManifestInfo, Variant } from '../types';
import { pathKey } from './classify';
import { mergeDrm, systemFromText } from './drm';

/** Atributos de una etiqueta HLS: `A=1,B="x,y",C=0x1`. */
function hlsAttrs(list: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of list.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) {
    out[m[1]!] = m[3] ?? m[2] ?? '';
  }
  return out;
}

function xmlAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1]!] = m[2] ?? m[3] ?? '';
  }
  return out;
}

function int(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function resolve(uri: string, base: string): string | null {
  try {
    return pathKey(new URL(uri, base).href);
  } catch {
    return null;
  }
}

const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;
const MAX_AUDIO_LANGS = 8;

/** Idiomas de las pistas de audio, sin repetir. Solo cuenta si hay más de uno entre los que elegir. */
function tidyLangs(langs: string[]): string[] | undefined {
  const clean = [...new Set(langs.map((lang) => lang.trim().toLowerCase()).filter((lang) => LANGUAGE.test(lang)))];
  return clean.length > 1 ? clean.slice(0, MAX_AUDIO_LANGS) : undefined;
}

/** Mayor calidad primero, sin repetidos. */
function tidyVariants(variants: Variant[]): Variant[] {
  const seen = new Set<string>();
  return variants
    .filter((v) => {
      const key = `${v.height ?? ''}x${v.bandwidth ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

/** Lee una lista HLS. `null` si el texto no es HLS (p. ej. una página de error). */
export function parseHls(text: string, baseUrl: string): ManifestInfo | null {
  if (!/^﻿?\s*#EXTM3U/.test(text)) return null;

  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const variants: Variant[] = [];
  const children = new Set<string>();
  const langs: string[] = [];
  let drm: DrmSystem[] = [];
  let encryption: ManifestInfo['encryption'];

  const addChild = (uri: string | undefined) => {
    const key = uri ? resolve(uri, baseUrl) : null;
    if (key) children.add(key);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = hlsAttrs(line.slice(line.indexOf(':') + 1));
      const res = attrs.RESOLUTION?.match(/^(\d+)x(\d+)$/);
      variants.push({
        width: int(res?.[1]),
        height: int(res?.[2]),
        bandwidth: int(attrs.BANDWIDTH),
      });
      const uri = lines.slice(i + 1).find((l) => l !== '' && !l.startsWith('#'));
      addChild(uri);
    } else if (line.startsWith('#EXT-X-MEDIA:') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const attrs = hlsAttrs(line.slice(line.indexOf(':') + 1));
      addChild(attrs.URI);
      if (attrs.TYPE === 'AUDIO' && attrs.LANGUAGE) langs.push(attrs.LANGUAGE);
    } else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = hlsAttrs(line.slice(line.indexOf(':') + 1));
      const method = (attrs.METHOD ?? 'NONE').toUpperCase();
      if (method === 'NONE') continue;
      const keyFormat = attrs.KEYFORMAT ?? 'identity';
      const system = systemFromText(`${keyFormat} ${attrs.URI ?? ''}`);
      if (system) {
        drm = mergeDrm(drm, [system]);
      } else if (keyFormat.toLowerCase() === 'identity') {
        // Clave servida por una URL normal: cifrado del propio protocolo, no DRM.
        encryption = method === 'AES-128' ? 'aes-128' : 'sample-aes';
      } else {
        drm = mergeDrm(drm, ['unknown']);
      }
    }
  }

  const isMaster = variants.length > 0;
  const audioLangs = isMaster ? tidyLangs(langs) : undefined;
  return {
    playlistType: isMaster ? 'master' : 'media',
    variants: tidyVariants(variants),
    children: isMaster ? [...children] : [],
    drm,
    ...(encryption && drm.length === 0 ? { encryption } : {}),
    ...(audioLangs ? { audioLangs } : {}),
  };
}

/** URL completa (con su query) de la primera variante de una lista maestra, o `null`. */
export function firstVariantUrl(text: string, baseUrl: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const at = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF:'));
  if (at === -1) return null;
  const uri = lines.slice(at + 1).find((l) => l !== '' && !l.startsWith('#'));
  if (!uri) return null;
  try {
    const url = new URL(uri, baseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Lo que una lista hija añade a su maestra. El cifrado y las claves de DRM se
 * declaran casi siempre en la lista de segmentos, no en la maestra.
 */
export function mergeChildInfo(master: ManifestInfo, child: ManifestInfo): ManifestInfo {
  const drm = mergeDrm(master.drm, child.drm);
  const encryption = drm.length > 0 ? undefined : (master.encryption ?? child.encryption);
  const { encryption: _own, ...rest } = master;
  return { ...rest, drm, ...(encryption ? { encryption } : {}) };
}

/**
 * Lee un manifiesto DASH. `null` si el texto no es un MPD.
 * Se hace con expresiones regulares porque el service worker no tiene DOMParser.
 */
export function parseDash(text: string): ManifestInfo | null {
  if (!/<MPD[\s>]/.test(text)) return null;

  const variants: Variant[] = [];
  const langs: string[] = [];
  let drm: DrmSystem[] = [];
  let sawProtection = false;
  let set: Record<string, string> = {};

  for (const m of text.matchAll(/<(?:\w+:)?(AdaptationSet|Representation|ContentProtection)\b([^>]*)>/g)) {
    const attrs = xmlAttrs(m[2]!);
    if (m[1] === 'AdaptationSet') {
      set = attrs;
    } else if (m[1] === 'Representation') {
      const mime = attrs.mimeType ?? set.mimeType ?? '';
      const height = int(attrs.height ?? set.height);
      const isVideo = mime.startsWith('video') || set.contentType === 'video' || height !== undefined;
      if (isVideo) {
        variants.push({
          width: int(attrs.width ?? set.width),
          height,
          bandwidth: int(attrs.bandwidth),
        });
      } else if ((mime.startsWith('audio') || set.contentType === 'audio') && (attrs.lang ?? set.lang)) {
        langs.push((attrs.lang ?? set.lang)!);
      }
    } else {
      sawProtection = true;
      const system = systemFromText(attrs.schemeIdUri ?? '');
      if (system) drm = mergeDrm(drm, [system]);
    }
  }
  if (sawProtection && drm.length === 0) drm = ['unknown'];

  const audioLangs = tidyLangs(langs);
  return { variants: tidyVariants(variants), children: [], drm, ...(audioLangs ? { audioLangs } : {}) };
}
