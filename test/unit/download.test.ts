import { describe, expect, it } from 'vitest';
import { toHostCookies } from '../../lib/cookies';
import { MAX_JOBS, activeJobs, addJob, applyEvent, clearFinished, failActive } from '../../lib/download/jobs';
import { cleanName, nameFromUrl, proposeName } from '../../lib/filename';
import { formatEta, formatSpeed, qualityOptions } from '../../lib/format';
import type { DownloadJob } from '../../lib/types';

const job = (id: string, extra: Partial<DownloadJob> = {}): DownloadJob => ({
  id,
  tabId: 1,
  name: `Clase ${id}`,
  kind: 'hls',
  status: 'starting',
  startedAt: 1,
  ...extra,
});

describe('lista de descargas', () => {
  it('la más reciente va primero', () => {
    const jobs = addJob(addJob([], job('a')), job('b'));
    expect(jobs.map((j) => j.id)).toEqual(['b', 'a']);
  });

  it('el progreso actualiza la descarga y no toca las demás', () => {
    let jobs = [job('a'), job('b')];
    jobs = applyEvent(jobs, { type: 'progress', id: 'a', stage: 'downloading', percent: 42.5, speed: 1000, eta: 30, totalBytes: 5000 }, 10);
    expect(jobs[0]).toMatchObject({ status: 'downloading', percent: 42.5, speed: 1000, eta: 30, totalBytes: 5000 });
    expect(jobs[1]!.status).toBe('starting');

    // Un evento sin porcentaje no borra el que ya había.
    jobs = applyEvent(jobs, { type: 'progress', id: 'a', stage: 'downloading', percent: null, speed: null, eta: null }, 11);
    expect(jobs[0]!.percent).toBe(42.5);
    expect(jobs[0]!.speed).toBeUndefined();
  });

  it('al unir vídeo y audio ya no hay velocidad ni tiempo restante', () => {
    let jobs = applyEvent([job('a')], { type: 'progress', id: 'a', stage: 'downloading', percent: 99, speed: 5, eta: 1 }, 1);
    jobs = applyEvent(jobs, { type: 'progress', id: 'a', stage: 'processing', percent: 100 }, 2);
    expect(jobs[0]).toMatchObject({ status: 'processing', percent: 100 });
    expect(jobs[0]!.speed).toBeUndefined();
    expect(jobs[0]!.eta).toBeUndefined();
  });

  it('en cola: sigue viva, sin progreso que enseñar, hasta que le toca', () => {
    let jobs = applyEvent([job('a'), job('b')], { type: 'progress', id: 'a', stage: 'queued' }, 1);
    expect(jobs[0]).toMatchObject({ status: 'queued' });
    expect(jobs[0]!.percent).toBeUndefined();
    expect(activeJobs(jobs).map((j) => j.id)).toEqual(['a', 'b']);
    jobs = applyEvent(jobs, { type: 'progress', id: 'a', stage: 'downloading', percent: 3 }, 2);
    expect(jobs[0]).toMatchObject({ status: 'downloading', percent: 3 });
    // Y se puede cancelar mientras espera.
    const cancelled = applyEvent([job('c', { status: 'queued' })], { type: 'cancelled', id: 'c' }, 3);
    expect(cancelled[0]).toMatchObject({ status: 'cancelled', finishedAt: 3 });
    // Si el ayudante se cierra, las que esperaban también fallan.
    expect(failActive([job('d', { status: 'queued' })], 'cerrado', 4)[0]!.status).toBe('error');
    expect(clearFinished([job('e', { status: 'queued' })])).toHaveLength(1);
  });

  it('las respuestas sobre la carpeta no tocan ninguna descarga, aunque coincida el identificador', () => {
    const jobs = [job('a', { status: 'downloading', percent: 10 })];
    expect(applyEvent(jobs, { type: 'folder', id: 'a', ok: true, outDir: '/home/ana/Cine' }, 1)).toEqual(jobs);
    expect(applyEvent(jobs, { type: 'waiting', id: 'a' }, 1)).toEqual(jobs);
  });

  it('terminar, cancelar y fallar cierran la descarga', () => {
    const done = applyEvent([job('a')], { type: 'done', id: 'a', path: '/v/Clase a.mp4', size: 99 }, 50);
    expect(done[0]).toMatchObject({ status: 'done', percent: 100, path: '/v/Clase a.mp4', size: 99, finishedAt: 50 });
    expect(applyEvent([job('a')], { type: 'cancelled', id: 'a' }, 50)[0]!.status).toBe('cancelled');
    const failed = applyEvent([job('a')], { type: 'error', id: 'a', message: 'HTTP 403' }, 50);
    expect(failed[0]).toMatchObject({ status: 'error', error: 'HTTP 403' });
  });

  it('una descarga cerrada no se reabre con un evento rezagado', () => {
    let jobs = applyEvent([job('a')], { type: 'cancelled', id: 'a' }, 5);
    jobs = applyEvent(jobs, { type: 'progress', id: 'a', stage: 'downloading', percent: 80 }, 6);
    jobs = applyEvent(jobs, { type: 'done', id: 'a', path: '/x', size: 1 }, 7);
    expect(jobs[0]!.status).toBe('cancelled');
  });

  it('ignora eventos que no son de ninguna descarga', () => {
    const jobs = [job('a')];
    expect(applyEvent(jobs, { type: 'error', message: 'Mensaje ilegible' }, 1)).toEqual(jobs);
    expect(applyEvent(jobs, { type: 'pong', version: '1', ytDlp: '1', ffmpeg: true, outDir: '/v' }, 1)).toEqual(jobs);
    expect(applyEvent(jobs, { type: 'done', id: 'otra', path: '/x', size: 1 }, 1)).toEqual(jobs);
  });

  it('si el ayudante se cierra, fallan solo las que estaban en marcha', () => {
    const jobs = failActive([job('a'), job('b', { status: 'done' }), job('c', { status: 'processing' })], 'se cerró', 9);
    expect(jobs.map((j) => j.status)).toEqual(['error', 'done', 'error']);
    expect(jobs[0]!.error).toBe('se cerró');
    expect(activeJobs(jobs)).toEqual([]);
  });

  it('el tope de la lista se lleva primero las terminadas más antiguas', () => {
    let jobs: DownloadJob[] = [job('activa-vieja', { status: 'downloading' })];
    for (let i = 0; i < MAX_JOBS + 5; i++) jobs = addJob(jobs, job(`t${i}`, { status: 'done' }));
    expect(jobs).toHaveLength(MAX_JOBS);
    expect(jobs.some((j) => j.id === 'activa-vieja')).toBe(true);
    expect(jobs.some((j) => j.id === 't0')).toBe(false);
    expect(jobs[0]!.id).toBe(`t${MAX_JOBS + 4}`);
  });

  it('limpiar deja solo las que siguen en marcha', () => {
    const jobs = clearFinished([job('a', { status: 'done' }), job('b', { status: 'downloading' }), job('c', { status: 'error' })]);
    expect(jobs.map((j) => j.id)).toEqual(['b']);
  });
});

describe('nombre del archivo', () => {
  it('cleanName quita lo que no puede ir en un nombre', () => {
    expect(cleanName('  Clase 3: Inyección/SQL?  ')).toBe('Clase 3 Inyección SQL');
    expect(cleanName('..oculto..')).toBe('oculto');
    expect(cleanName('100% práctico')).toBe('100 práctico');
    expect(cleanName('a\u0000b\nc')).toBe('a b c');
    expect(cleanName('x'.repeat(400)).length).toBeLessThanOrEqual(120);
  });

  it('nameFromUrl saca palabras de la ruta', () => {
    expect(nameFromUrl('https://academia.test/curso/redes/clase/12?x=1')).toBe('curso redes clase 12');
    expect(nameFromUrl('https://academia.test/')).toBe('academia.test');
    expect(nameFromUrl('no es url')).toBe('');
  });

  it('prefiere el h1, luego og:title, luego el título de la pestaña', () => {
    const url = 'https://academia.test/curso/redes/clase/7';
    expect(proposeName({ h1: 'Escaneo con Nmap', og: 'Curso de redes', doc: 'Academia' }, url)).toBe('Escaneo con Nmap');
    expect(proposeName({ h1: '', og: 'Curso de redes', doc: 'Academia' }, url)).toBe('Curso de redes');
    expect(proposeName({ h1: '', og: '', doc: 'Clase 7 | Academia' }, url)).toBe('Clase 7 Academia');
  });

  it('un título que es solo el nombre del sitio se completa con la ruta', () => {
    const title = { h1: '', og: '', doc: 'Academia' };
    expect(proposeName(title, 'https://academia.test/curso/redes/clase/12')).toBe('Academia curso redes clase 12');
    expect(proposeName(title, 'https://academia.test/curso/redes/clase/13')).not.toBe(
      proposeName(title, 'https://academia.test/curso/redes/clase/12'),
    );
  });

  it('sin título usa la ruta, y sin nada, "video"', () => {
    expect(proposeName(undefined, 'https://academia.test/curso/redes/clase/7')).toBe('curso redes clase 7');
    expect(proposeName({ h1: '', og: '', doc: '' }, '')).toBe('video');
  });
});

describe("cookies para el ayudante", () => {
  const cookie = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    value: 'v',
    domain: 'academia.test',
    path: '/',
    secure: true,
    httpOnly: true,
    hostOnly: true,
    session: true,
    sameSite: 'lax',
    storeId: 'firefox-default',
    ...extra,
  });

  it('quita repetidas y deja solo los campos que usa el ayudante', () => {
    const result = toHostCookies([cookie('session'), cookie('session', { value: 'nueva' }), cookie('pref', { expirationDate: 1900000000 })]);
    expect(result).toEqual([
      { name: 'session', value: 'nueva', domain: 'academia.test', path: '/', secure: true, httpOnly: true, hostOnly: true },
      { name: 'pref', value: 'v', domain: 'academia.test', path: '/', secure: true, httpOnly: true, hostOnly: true, expirationDate: 1900000000 },
    ]);
  });

  it('la misma cookie en otro dominio o ruta es otra cookie', () => {
    expect(toHostCookies([cookie('a'), cookie('a', { domain: 'cdn.test' }), cookie('a', { path: '/x' })])).toHaveLength(3);
  });
});

describe('formato de progreso', () => {
  it('formatSpeed', () => {
    expect(formatSpeed(3.2 * 1024 * 1024)).toBe('3,2 MB/s');
    expect(formatSpeed(500 * 1024)).toBe('500 KB/s');
  });

  it('formatEta', () => {
    expect(formatEta(40)).toBe('quedan 40 s');
    expect(formatEta(170)).toBe('quedan 3 min');
    expect(formatEta(3900)).toBe('queda 1 h 5 min');
    expect(formatEta(7200)).toBe('quedan 2 h');
  });

  it('qualityOptions', () => {
    expect(qualityOptions([{ height: 480 }, { height: 1080 }, { height: 720 }, { height: 1080 }, {}])).toEqual([1080, 720, 480]);
  });
});
