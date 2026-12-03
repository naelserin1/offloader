import { describe, expect, it } from 'vitest';
import { candidateId, classify, extensionOf, pathKey, sizeFromHeaders } from '../../lib/detect/classify';

describe('classify', () => {
  it('reconoce HLS por extensión y por content-type', () => {
    expect(classify({ url: 'https://cdn.test/v/master.m3u8?token=abc' })).toBe('hls');
    expect(classify({ url: 'https://cdn.test/v/play', contentType: 'application/vnd.apple.mpegurl' })).toBe('hls');
    expect(classify({ url: 'https://cdn.test/v/play', contentType: 'Application/X-MpegURL; charset=utf-8' })).toBe('hls');
  });

  it('reconoce DASH por extensión y por content-type', () => {
    expect(classify({ url: 'https://cdn.test/v/manifest.mpd' })).toBe('dash');
    expect(classify({ url: 'https://cdn.test/v/x', contentType: 'application/dash+xml' })).toBe('dash');
  });

  it('descarta los segmentos de un stream', () => {
    expect(classify({ url: 'https://cdn.test/v/seg-001.ts', contentType: 'video/mp2t' })).toBeNull();
    expect(classify({ url: 'https://cdn.test/v/chunk-3.m4s', contentType: 'video/mp4' })).toBeNull();
    expect(classify({ url: 'https://cdn.test/v/seg', contentType: 'video/iso.segment' })).toBeNull();
    expect(classify({ url: 'https://cdn.test/v/subs.vtt', contentType: 'text/vtt' })).toBeNull();
  });

  it('reconoce archivos directos', () => {
    expect(classify({ url: 'https://cdn.test/clase.mp4', contentType: 'video/mp4', size: 50_000_000 })).toBe('direct');
    expect(classify({ url: 'https://cdn.test/get?id=1', contentType: 'video/webm' })).toBe('direct');
    expect(classify({ url: 'https://cdn.test/clase.mp4', contentType: 'application/octet-stream' })).toBe('direct');
    expect(classify({ url: 'https://cdn.test/clase.mp4' })).toBe('direct');
  });

  it('no se fía de la extensión si el servidor dice que es otra cosa', () => {
    expect(classify({ url: 'https://site.test/watch.mp4', contentType: 'text/html' })).toBeNull();
  });

  it('descarta vídeos diminutos', () => {
    expect(classify({ url: 'https://cdn.test/thumb.mp4', contentType: 'video/mp4', size: 40_000 })).toBeNull();
  });

  it('ignora lo que no es http(s) o no es vídeo', () => {
    expect(classify({ url: 'blob:https://site.test/1234' })).toBeNull();
    expect(classify({ url: 'data:video/mp4;base64,AAAA' })).toBeNull();
    expect(classify({ url: 'no es una url' })).toBeNull();
    expect(classify({ url: 'https://site.test/app.js', contentType: 'text/javascript' })).toBeNull();
    expect(classify({ url: 'https://site.test/api', contentType: 'application/json' })).toBeNull();
  });
});

describe('utilidades de URL y cabeceras', () => {
  it('extensionOf', () => {
    expect(extensionOf('/a/b/Video.MP4')).toBe('mp4');
    expect(extensionOf('/a.b/c')).toBe('');
    expect(extensionOf('/')).toBe('');
  });

  it('sizeFromHeaders prefiere el total de Content-Range', () => {
    expect(sizeFromHeaders('1024', 'bytes 0-1023/987654')).toBe(987654);
    expect(sizeFromHeaders('5000', undefined)).toBe(5000);
    expect(sizeFromHeaders('1024', 'bytes 0-1023/*')).toBe(1024);
    expect(sizeFromHeaders(undefined, undefined)).toBeUndefined();
    expect(sizeFromHeaders('abc', undefined)).toBeUndefined();
  });

  it('candidateId ignora el fragmento pero no la query', () => {
    expect(candidateId('hls', 'https://a.test/x.m3u8?t=1#frag')).toBe('hls:https://a.test/x.m3u8?t=1');
    expect(candidateId('hls', 'https://a.test/x.m3u8?t=1')).not.toBe(candidateId('hls', 'https://a.test/x.m3u8?t=2'));
  });

  it('pathKey quita query y fragmento', () => {
    expect(pathKey('https://a.test/v/720.m3u8?token=1#x')).toBe('https://a.test/v/720.m3u8');
  });
});
