import { describe, expect, it } from 'vitest';
import { psshSystems } from '../../lib/detect/drm';
import { firstVariantUrl, mergeChildInfo, parseDash, parseHls } from '../../lib/detect/manifest';

const BASE = 'https://cdn.test/video/master.m3u8?token=abc';

const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="es",URI="audio/es.m3u8?token=abc"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
360p/index.m3u8?token=abc

#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"
https://other.test/1080p/index.m3u8
`;

const MEDIA = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg-0.ts
#EXTINF:6.0,
seg-1.ts
#EXT-X-ENDLIST
`;

const DUBBED = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Español",LANGUAGE="es",DEFAULT=YES,URI="audio/es.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="EN",URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-hd",NAME="English 5.1",LANGUAGE="en",URI="audio/en51.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Français",LANGUAGE="fr",URI="subs/fr.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Raro",LANGUAGE="--exec",URI="audio/x.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8
`;

describe('idiomas del audio', () => {
  it('HLS: los de las pistas de audio, sin repetir y sin contar los subtítulos', () => {
    expect(parseHls(DUBBED, BASE)!.audioLangs).toEqual(['es', 'en']);
  });

  it('con una sola pista no hay nada que elegir', () => {
    expect(parseHls(MASTER, BASE)!.audioLangs).toBeUndefined();
    const single = DUBBED.split('\n').filter((line) => !/LANGUAGE="(EN|en)"/.test(line)).join('\n');
    expect(parseHls(single, BASE)!.audioLangs).toBeUndefined();
  });

  it('DASH: el idioma de cada grupo de audio', () => {
    const mpd = `<MPD><Period>
      <AdaptationSet contentType="video"><Representation height="1080" bandwidth="5000000"/></AdaptationSet>
      <AdaptationSet contentType="audio" lang="es"><Representation bandwidth="128000"/><Representation bandwidth="64000"/></AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="en-US"><Representation bandwidth="128000"/></AdaptationSet>
      <AdaptationSet contentType="text" lang="fr"><Representation bandwidth="1000"/></AdaptationSet>
    </Period></MPD>`;
    const info = parseDash(mpd)!;
    expect(info.audioLangs).toEqual(['es', 'en-us']);
    expect(info.variants).toEqual([{ width: undefined, height: 1080, bandwidth: 5000000 }]);
  });

  it('la lista hija no borra los idiomas de la maestra', () => {
    const merged = mergeChildInfo(parseHls(DUBBED, BASE)!, parseHls(MEDIA, BASE)!);
    expect(merged.audioLangs).toEqual(['es', 'en']);
  });
});

describe('parseHls', () => {
  it('lee variantes y listas hijas de un maestro', () => {
    const info = parseHls(MASTER, BASE)!;
    expect(info.playlistType).toBe('master');
    expect(info.variants.map((v) => v.height)).toEqual([1080, 720, 360]);
    expect(info.variants[0]).toEqual({ width: 1920, height: 1080, bandwidth: 5000000 });
    expect(info.children).toEqual(
      expect.arrayContaining([
        'https://cdn.test/video/audio/es.m3u8',
        'https://cdn.test/video/360p/index.m3u8',
        'https://cdn.test/video/720p/index.m3u8',
        'https://other.test/1080p/index.m3u8',
      ]),
    );
    expect(info.children).toHaveLength(4);
    expect(info.drm).toEqual([]);
    expect(info.encryption).toBeUndefined();
  });

  it('una lista de segmentos es de tipo media, sin hijas', () => {
    const info = parseHls(MEDIA, BASE)!;
    expect(info.playlistType).toBe('media');
    expect(info.variants).toEqual([]);
    expect(info.children).toEqual([]);
  });

  it('AES-128 es cifrado estándar, no DRM', () => {
    const info = parseHls(MEDIA.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key",IV=0x1\n#EXTINF'), BASE)!;
    expect(info.drm).toEqual([]);
    expect(info.encryption).toBe('aes-128');
  });

  it('detecta FairPlay, Widevine y PlayReady', () => {
    const withKey = (key: string) => parseHls(`#EXTM3U\n${key}\n#EXTINF:6,\nseg.mp4\n`, BASE)!;
    expect(
      withKey('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"').drm,
    ).toEqual(['fairplay']);
    expect(
      withKey('#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"').drm,
    ).toEqual(['widevine']);
    expect(
      withKey('#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="x",KEYFORMAT="com.microsoft.playready"').drm,
    ).toEqual(['playready']);
    expect(withKey('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="x",KEYFORMAT="com.vendor.raro"').drm).toEqual(['unknown']);
  });

  it('METHOD=NONE no cuenta como cifrado', () => {
    const info = parseHls('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6,\nseg.ts\n', BASE)!;
    expect(info.drm).toEqual([]);
    expect(info.encryption).toBeUndefined();
  });

  it('devuelve null si no es HLS', () => {
    expect(parseHls('<!doctype html><html>403</html>', BASE)).toBeNull();
    expect(parseHls('', BASE)).toBeNull();
  });
});

describe('lista maestra y su primera variante', () => {
  it('firstVariantUrl resuelve la primera variante y conserva su query', () => {
    expect(firstVariantUrl(MASTER, BASE)).toBe('https://cdn.test/video/360p/index.m3u8?token=abc');
    expect(firstVariantUrl('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/abs/v.m3u8\n', 'https://a.test/api/lesson/1/manifest')).toBe(
      'https://a.test/abs/v.m3u8',
    );
  });

  it('firstVariantUrl no inventa nada si no hay variantes o no es http', () => {
    expect(firstVariantUrl(MEDIA, BASE)).toBeNull();
    expect(firstVariantUrl('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n', BASE)).toBeNull();
    expect(firstVariantUrl('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nfile:///etc/passwd\n', BASE)).toBeNull();
  });

  it('el cifrado declarado en la variante sube a la maestra', () => {
    const master = parseHls(MASTER, BASE)!;
    const child = parseHls(MEDIA.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="/key"\n#EXTINF'), BASE)!;
    const merged = mergeChildInfo(master, child);
    expect(merged.encryption).toBe('aes-128');
    expect(merged.drm).toEqual([]);
    // Lo demás sigue siendo lo de la maestra.
    expect(merged.playlistType).toBe('master');
    expect(merged.variants).toHaveLength(3);
    expect(merged.children).toHaveLength(4);
  });

  it('el DRM declarado en la variante sube a la maestra y manda sobre el cifrado', () => {
    const master = { ...parseHls(MASTER, BASE)!, encryption: 'aes-128' as const };
    const child = parseHls('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:6,\ns.mp4\n', BASE)!;
    const merged = mergeChildInfo(master, child);
    expect(merged.drm).toEqual(['fairplay']);
    expect(merged.encryption).toBeUndefined();
  });

  it('una variante sin cifrar no cambia nada', () => {
    const master = parseHls(MASTER, BASE)!;
    expect(mergeChildInfo(master, parseHls(MEDIA, BASE)!)).toEqual(master);
  });
});

const MPD = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="1" bandwidth="1500000" width="1280" height="720"/>
      <Representation id="2" bandwidth="400000" width="640" height="360"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <Representation id="3" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

describe('parseDash', () => {
  it('lee las representaciones de vídeo e ignora el audio', () => {
    const info = parseDash(MPD)!;
    expect(info.variants.map((v) => v.height)).toEqual([720, 360]);
    expect(info.drm).toEqual([]);
    expect(info.playlistType).toBeUndefined();
  });

  it('detecta ContentProtection', () => {
    const protect = (inner: string) => parseDash(MPD.replace('<Representation id="1"', `${inner}\n<Representation id="1"`))!;
    expect(
      protect(
        '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>' +
          '<ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/>' +
          '<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"/>',
      ).drm,
    ).toEqual(['widevine', 'playready']);
    expect(protect('<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>').drm).toEqual(['unknown']);
  });

  it('devuelve null si no es un MPD', () => {
    expect(parseDash('<html></html>')).toBeNull();
  });
});

/** Caja PSSH mínima (versión 0, sin datos) para un SystemID. */
function pssh(uuid: string): Uint8Array {
  const box = new Uint8Array(32);
  const view = new DataView(box.buffer);
  view.setUint32(0, 32);
  box.set([0x70, 0x73, 0x73, 0x68], 4);
  const hex = uuid.replaceAll('-', '');
  for (let i = 0; i < 16; i++) box[12 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return box;
}

describe('psshSystems', () => {
  it('lee los sistemas de varias cajas seguidas', () => {
    const a = pssh('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed');
    const b = pssh('9a04f079-9840-4286-ab92-e65be0885f95');
    const both = new Uint8Array(64);
    both.set(a, 0);
    both.set(b, 32);
    expect(psshSystems(both.buffer)).toEqual(['widevine', 'playready']);
  });

  it('un sistema que no conoce es unknown, y datos rotos no revientan', () => {
    expect(psshSystems(pssh('00000000-0000-0000-0000-000000000001').buffer as ArrayBuffer)).toEqual(['unknown']);
    expect(psshSystems(new Uint8Array([1, 2, 3]).buffer)).toEqual([]);
    expect(psshSystems(new Uint8Array(40).buffer)).toEqual([]);
  });
});
