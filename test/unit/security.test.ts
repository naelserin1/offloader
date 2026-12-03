import { describe, expect, it } from 'vitest';
import { allowedForTarget, type BrowserCookie } from '../../lib/cookies';
import { candidateId } from '../../lib/detect/classify';
import { addCandidate, emptyTab, pendingInspection } from '../../lib/detect/state';
import { crossSiteCookieAllowed, inspectPolicy, isPrivateHost, sameSite, siteOf } from '../../lib/security/origin';

describe('siteOf / sameSite', () => {
  it('reduce un host a su dominio registrable', () => {
    expect(siteOf('https://api.academia.test/lesson/1')).toBe('academia.test');
    expect(siteOf('https://academia.test/')).toBe('academia.test');
    expect(siteOf('https://a.b.c.example.com:8443/x')).toBe('example.com');
  });

  it('respeta los dominios de país de dos niveles', () => {
    expect(siteOf('https://www.tienda.co.uk/')).toBe('tienda.co.uk');
    expect(siteOf('https://campus.uni.edu.ar/')).toBe('uni.edu.ar');
    expect(sameSite('https://victima.co.uk/', 'https://atacante.co.uk/')).toBe(false);
  });

  it('en alojamientos compartidos cada subdominio es un sitio distinto', () => {
    expect(siteOf('https://alguien.github.io/proyecto')).toBe('alguien.github.io');
    expect(sameSite('https://victima.github.io/', 'https://atacante.github.io/')).toBe(false);
    expect(sameSite('https://vz-1.b-cdn.net/a', 'https://vz-2.b-cdn.net/b')).toBe(false);
  });

  it('IPs, localhost y nombres sin puntos son su propio sitio', () => {
    expect(siteOf('http://127.0.0.1:8787/x')).toBe('127.0.0.1');
    expect(siteOf('http://localhost:3000/')).toBe('localhost');
    expect(siteOf('http://[::1]:8080/')).toBe('[::1]');
    expect(sameSite('http://127.0.0.1:1/a', 'http://127.0.0.1:2/b')).toBe(true);
    expect(sameSite('http://192.168.0.1/', 'http://192.168.0.2/')).toBe(false);
  });

  it('lo que no es http(s) no tiene sitio y nunca es "el mismo"', () => {
    expect(siteOf('file:///etc/passwd')).toBeNull();
    expect(siteOf('blob:https://a.test/1')).toBeNull();
    expect(siteOf('no es url')).toBeNull();
    expect(sameSite('about:blank', 'about:blank')).toBe(false);
    expect(sameSite('', '')).toBe(false);
  });

  it('subdominios del mismo dominio son el mismo sitio', () => {
    expect(sameSite('https://academia.test/curso/1', 'https://api.academia.test/m')).toBe(true);
    expect(sameSite('https://www.site.com/', 'https://cdn.site.com/v.m3u8')).toBe(true);
    expect(sameSite('https://site.com/', 'https://site.com.evil.test/')).toBe(false);
  });
});

describe('isPrivateHost', () => {
  it('reconoce la propia máquina y la red local', () => {
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.8.9.1', '10.0.0.5', '172.16.0.1', '172.31.255.1',
      '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '[::1]', 'fd12:3456::1', 'fe80::1',
      'router.lan', 'nas.local', 'servidor.internal', 'impresora']) {
      expect(isPrivateHost(host), host).toBe(true);
    }
  });

  it('no confunde direcciones públicas', () => {
    for (const host of ['academia.test', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.1.1', '100.128.0.1',
      'localhost.evil.test', '2001:4860:4860::8888', 'local.example.com']) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });
});

describe('inspectPolicy: qué puede releer la extensión por su cuenta', () => {
  const page = 'https://academia.test/curso/redes/clase/1';

  it('mismo sitio: con la sesión, como hace el propio reproductor', () => {
    expect(inspectPolicy('https://academia.test/api/lesson/1/manifest', page)).toBe('with-session');
    expect(inspectPolicy('https://api.academia.test/m.m3u8', page)).toBe('with-session');
  });

  it('otro sitio: sin cookies', () => {
    expect(inspectPolicy('https://vz-academia.b-cdn.net/x/playlist.m3u8', page)).toBe('anonymous');
    expect(inspectPolicy('https://banco.example/cuenta/exportar.m3u8', 'https://atacante.example/')).toBe('anonymous');
  });

  it('una página pública no puede hacernos tantear la red local', () => {
    for (const target of ['http://192.168.0.1/cgi-bin/reboot.m3u8', 'http://127.0.0.1:8080/x.mpd', 'http://localhost/x.m3u8',
      'http://router.lan/a.m3u8', 'http://169.254.169.254/latest/meta-data.mpd', 'http://[::1]/x.m3u8']) {
      expect(inspectPolicy(target, 'https://atacante.example/'), target).toBe('never');
    }
  });

  it('entre direcciones locales sí se permite (servidor de medios propio, pruebas)', () => {
    expect(inspectPolicy('http://127.0.0.1:8787/media/hls/master.m3u8', 'http://127.0.0.1:8787/index.html')).toBe('with-session');
    expect(inspectPolicy('http://192.168.1.50/v/master.m3u8', 'http://nas.local/')).toBe('anonymous');
  });

  it('lo que no es http(s) no se pide nunca', () => {
    expect(inspectPolicy('file:///etc/passwd', page)).toBe('never');
    expect(inspectPolicy('no es url', page)).toBe('never');
  });
});

describe('cookies que acompañan a una descarga', () => {
  const cookie = (name: string, sameSiteValue: string): BrowserCookie => ({
    name,
    value: 'v',
    domain: 'banco.example',
    path: '/',
    secure: true,
    httpOnly: true,
    hostOnly: true,
    sameSite: sameSiteValue,
  });
  const jar = [cookie('sesion', 'lax'), cookie('estricta', 'strict'), cookie('sin-marcar', 'unspecified'), cookie('widget', 'no_restriction')];

  it('mismo sitio que la página: van todas', () => {
    const allowed = allowedForTarget(jar, 'https://api.banco.example/v.m3u8', 'https://banco.example/cursos');
    expect(allowed.map((c) => c.name)).toEqual(['sesion', 'estricta', 'sin-marcar', 'widget']);
  });

  it('otro sitio: solo las que el propio sitio abrió con SameSite=None', () => {
    const allowed = allowedForTarget(jar, 'https://banco.example/cuenta/exportar.mp4', 'https://atacante.example/');
    expect(allowed.map((c) => c.name)).toEqual(['widget']);
  });

  it('crossSiteCookieAllowed solo acepta no_restriction', () => {
    expect(crossSiteCookieAllowed('no_restriction')).toBe(true);
    for (const value of ['lax', 'strict', 'unspecified', undefined, '']) {
      expect(crossSiteCookieAllowed(value), String(value)).toBe(false);
    }
  });
});

describe('qué manifiestos se releen', () => {
  it('uno que la página solo declara en el DOM no se relee', () => {
    const fromDom = 'https://banco.example/cuenta/borrar.m3u8';
    const fromNetwork = 'https://cdn.test/v/master.m3u8';
    let state = addCandidate(emptyTab('https://atacante.example/'), {
      id: candidateId('hls', fromDom),
      kind: 'hls',
      url: fromDom,
      frameId: 0,
      source: 'dom',
      detectedAt: 1,
    });
    state = addCandidate(state, {
      id: candidateId('hls', fromNetwork),
      kind: 'hls',
      url: fromNetwork,
      frameId: 0,
      source: 'network',
      detectedAt: 2,
    });
    expect(pendingInspection(state).map((c) => c.url)).toEqual([fromNetwork]);
  });
});
