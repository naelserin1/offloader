import type { DrmSystem } from '../types';

/** Identificadores de sistema (los mismos en cajas PSSH y en `ContentProtection` de DASH). */
const SYSTEM_IDS: Record<string, DrmSystem> = {
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'widevine',
  '9a04f079-9840-4286-ab92-e65be0885f95': 'playready',
  '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'fairplay',
  'e2719d58-a985-b3c9-781a-b030af78d30e': 'clearkey',
  '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'clearkey',
};

const LABELS: Record<DrmSystem, string> = {
  widevine: 'Widevine',
  playready: 'PlayReady',
  fairplay: 'FairPlay',
  clearkey: 'ClearKey',
  unknown: 'sistema desconocido',
};

export function systemFromUuid(uuid: string): DrmSystem {
  return SYSTEM_IDS[uuid.toLowerCase()] ?? 'unknown';
}

/** Busca un UUID de sistema conocido dentro de un texto (p. ej. `urn:uuid:…` o un KEYFORMAT). */
export function systemFromText(text: string): DrmSystem | null {
  const lower = text.toLowerCase();
  for (const [uuid, system] of Object.entries(SYSTEM_IDS)) {
    if (lower.includes(uuid)) return system;
  }
  if (lower.includes('com.apple.streamingkeydelivery') || lower.includes('fairplay')) return 'fairplay';
  if (lower.includes('com.widevine')) return 'widevine';
  if (lower.includes('com.microsoft.playready')) return 'playready';
  return null;
}

export function drmLabel(systems: readonly DrmSystem[]): string {
  return systems.map((s) => LABELS[s]).join(', ');
}

/** Une listas de sistemas sin repetir. Si hay alguno conocido, `unknown` sobra. */
export function mergeDrm(a: readonly DrmSystem[], b: readonly DrmSystem[]): DrmSystem[] {
  const all = [...new Set([...a, ...b])];
  const known = all.filter((s) => s !== 'unknown');
  return known.length > 0 ? known : all;
}

/**
 * Sistemas DRM anunciados en el `initData` de un evento `encrypted` de tipo `cenc`:
 * una o varias cajas PSSH seguidas, cada una con su SystemID en el byte 12.
 */
export function psshSystems(initData: ArrayBuffer): DrmSystem[] {
  const view = new DataView(initData);
  const found: DrmSystem[] = [];
  let offset = 0;
  while (offset + 28 <= view.byteLength) {
    const size = view.getUint32(offset);
    const isPssh = view.getUint32(offset + 4) === 0x70737368; // 'pssh'
    if (size < 28 || offset + size > view.byteLength) break;
    if (isPssh) {
      let hex = '';
      for (let i = 0; i < 16; i++) hex += view.getUint8(offset + 12 + i).toString(16).padStart(2, '0');
      const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      found.push(systemFromUuid(uuid));
    }
    offset += size;
  }
  return mergeDrm(found, []);
}
