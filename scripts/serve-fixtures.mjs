#!/usr/bin/env node
// Servidor estático mínimo para test/fixtures/. Solo escucha en 127.0.0.1.
// Uso: node scripts/serve-fixtures.mjs   (PORT=8787 por defecto)
//
// Dos prefijos especiales, para probar descargas:
//   /private/…  exige la cookie de sesión de prueba; sin ella responde 403.
//   /slow/…     sirve el archivo a trozos, despacio, para poder cancelar a medias.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../test/fixtures', import.meta.url)));

export const SESSION_COOKIE = 'offloader_session=valid';
const HLS_TYPE = 'application/vnd.apple.mpegurl';
const SLOW_CHUNK = 16 * 1024;
const SLOW_INTERVAL_MS = 150;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.m3u8': HLS_TYPE,
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/**
 * Rutas que se sirven desde otro archivo, como hace una API real: sin extensión,
 * con el tipo que se diga aquí y, si hace falta, con más cabeceras.
 */
const ALIASES = {
  '/api/lesson/1/manifest': { file: '/media/hls-aes/master.m3u8', type: `${HLS_TYPE}; charset=utf-8` },
  // Un documento que solo se reconoce por el nombre con el que el sitio dice que se guarde.
  '/api/material/7': {
    file: '/media/docs/apuntes.pdf',
    type: 'application/octet-stream',
    headers: { 'Content-Disposition': 'attachment; filename="Guia del curso.pdf"' },
  },
  // Lo que devuelve un sitio cuando la sesión caducó: una página, aunque la dirección acabe en .pdf.
  '/docs/caducado.pdf': { file: '/static/sesion-caducada.html', type: 'text/html; charset=utf-8' },
};

/**
 * Peticiones recibidas, para que las pruebas comprueben quién pidió qué y con
 * qué sesión. Solo en memoria; solo guarda ruta, host y si traía la cookie.
 */
const requests = [];

function handle(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  const cookies = (req.headers.cookie ?? '').split(';').map((c) => c.trim());
  requests.push({ path: pathname, host: req.headers.host ?? '', session: cookies.includes(SESSION_COOKIE) });
  if (requests.length > 5000) requests.shift();

  if (pathname.startsWith('/private/')) {
    if (!cookies.includes(SESSION_COOKIE)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Hace falta iniciar sesión');
      return;
    }
    pathname = pathname.slice('/private'.length);
  }
  const slow = pathname.startsWith('/slow/');
  if (slow) pathname = pathname.slice('/slow'.length);

  const alias = ALIASES[pathname];
  const file = resolve(ROOT, `.${alias?.file ?? (pathname === '/' ? '/index.html' : pathname)}`);
  if (!file.startsWith(ROOT + sep)) {
    res.writeHead(403).end();
    return;
  }

  let size;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error('no es un archivo');
    size = stat.size;
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No existe');
    return;
  }

  const headers = {
    'Content-Type': alias?.type ?? TYPES[extname(file)] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...alias?.headers,
  };

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;

  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  if (!slow) {
    createReadStream(file, { start, end }).pipe(res);
    return;
  }

  const data = readFileSync(file).subarray(start, end + 1);
  let offset = 0;
  const timer = setInterval(() => {
    if (offset >= data.length) {
      clearInterval(timer);
      res.end();
      return;
    }
    res.write(data.subarray(offset, offset + SLOW_CHUNK));
    offset += SLOW_CHUNK;
  }, SLOW_INTERVAL_MS);
  res.on('close', () => clearInterval(timer));
}

/** Arranca el servidor. Con `port = 0` el sistema elige un puerto libre. */
export function startServer(port = 0) {
  const server = createServer(handle);
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      ok({ server, port: actual, url: `http://127.0.0.1:${actual}`, requests });
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await startServer(Number(process.env.PORT ?? 8787));
  console.log(`Fixtures en ${url}/`);
}
