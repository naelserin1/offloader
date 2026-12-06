import { describe, expect, it } from 'vitest';
import { candidateId } from '../../lib/detect/classify';
import {
  classifyDoc,
  docBadge,
  docFamily,
  docFromUrl,
  docFamilyLabel,
  docKindLabel,
  docSpecs,
  docTitle,
  filenameFromDisposition,
  isDocFormat,
  isGoogleDoc,
  unwrapViewer,
} from '../../lib/detect/docs';
import {
  MAX_CANDIDATES,
  MAX_DOCS,
  addCandidate,
  docCandidate,
  emptyTab,
  resetTab,
  setFrame,
  visibleCandidates,
  visibleDocs,
  withPageCandidate,
} from '../../lib/detect/state';
import { buildDiagnostic } from '../../lib/diagnostics';
import { pickQuick } from '../../lib/download/router';
import { kindLabel } from '../../lib/format';
import type { Candidate, TabState } from '../../lib/types';

const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const SCAN = { videoCount: 0, mseCount: 0, emeCount: 0 };

describe('qué es un documento', () => {
  it('por su tipo de contenido, aunque la dirección no diga nada', () => {
    expect(classifyDoc({ url: 'https://academia.test/api/material/12', contentType: 'application/pdf' })).toBe('pdf');
    expect(classifyDoc({ url: 'https://academia.test/descarga?id=5', contentType: `${PPTX_TYPE}; charset=binary` })).toBe('pptx');
    expect(classifyDoc({ url: 'https://academia.test/x', contentType: 'application/vnd.oasis.opendocument.presentation' })).toBe('odp');
    expect(classifyDoc({ url: 'https://academia.test/x', contentType: 'application/msword' })).toBe('doc');
    expect(classifyDoc({ url: 'https://academia.test/x', contentType: 'application/vnd.ms-excel' })).toBe('xls');
  });

  it('si el tipo no dice nada, por la extensión del nombre', () => {
    expect(classifyDoc({ url: 'https://cdn.test/t/Tema%201.PPTX?token=abc', contentType: 'application/octet-stream' })).toBe('pptx');
    expect(classifyDoc({ url: 'https://cdn.test/t/tema.pdf' })).toBe('pdf');
    expect(classifyDoc({ url: 'https://cdn.test/t/tema.key', contentType: 'application/zip' })).toBe('key');
    // El nombre que propone el servidor manda sobre el de la dirección.
    expect(
      classifyDoc({ url: 'https://cdn.test/get/99', contentType: 'application/octet-stream', disposition: 'attachment; filename="Tema 3.docx"' }),
    ).toBe('docx');
    expect(classifyDoc({ url: 'https://cdn.test/get/99', contentType: 'application/octet-stream' })).toBeNull();
  });

  it('una página web no es un documento aunque su dirección acabe en .pdf', () => {
    expect(classifyDoc({ url: 'https://academia.test/apuntes.pdf', contentType: 'text/html; charset=utf-8' })).toBeNull();
    expect(classifyDoc({ url: 'https://academia.test/tema.pptx', contentType: 'application/json' })).toBeNull();
    expect(classifyDoc({ url: 'https://academia.test/foto.pdf', contentType: 'image/png' })).toBeNull();
  });

  it('nada que ejecute algo al abrirse, ni comprimidos, ni lo que no es http', () => {
    for (const ext of ['pptm', 'docm', 'xlsm', 'exe', 'zip', 'html', 'js', 'sh', 'bat', 'scr']) {
      expect(isDocFormat(ext), ext).toBe(false);
      expect(classifyDoc({ url: `https://cdn.test/a.${ext}`, contentType: 'application/octet-stream' }), ext).toBeNull();
      expect(docFromUrl(`https://cdn.test/a.${ext}`), ext).toBeNull();
    }
    expect(classifyDoc({ url: 'file:///home/ana/a.pdf', contentType: 'application/pdf' })).toBeNull();
    expect(classifyDoc({ url: 'no es una url', contentType: 'application/pdf' })).toBeNull();
    expect(isDocFormat('constructor')).toBe(false);
  });

  it('las variantes de PowerPoint que comparten tipo se afinan por la extensión', () => {
    expect(classifyDoc({ url: 'https://cdn.test/pase.pps', contentType: 'application/vnd.ms-powerpoint' })).toBe('pps');
    expect(classifyDoc({ url: 'https://cdn.test/pase.ppsx', contentType: PPTX_TYPE })).toBe('ppsx');
    // Pero un tipo claro no se cambia por una extensión de otra cosa.
    expect(classifyDoc({ url: 'https://cdn.test/raro.docx', contentType: 'application/pdf' })).toBe('pdf');
  });

  it('la extensión es la de la ruta, no lo que haya en la query', () => {
    expect(docFromUrl('https://academia.test/ver.php?archivo=tema.pdf')).toBeNull();
    expect(docFromUrl('https://academia.test/docs/tema.pdf?v=2#pagina=3')).toBe('pdf');
    expect(docFromUrl('https://academia.test/docs/TEMA.ODT')).toBe('odt');
  });

  it('lee el nombre de Content-Disposition en sus dos formas', () => {
    expect(filenameFromDisposition('attachment; filename="Tema 1.pdf"')).toBe('Tema 1.pdf');
    expect(filenameFromDisposition("attachment; filename*=UTF-8''Presentaci%C3%B3n%20final.pptx")).toBe('Presentación final.pptx');
    expect(filenameFromDisposition('inline; filename=apuntes.pdf; size=3')).toBe('apuntes.pdf');
    // Sin carpetas: el nombre no puede sacar el archivo de su sitio.
    expect(filenameFromDisposition('attachment; filename="../../.bashrc"')).toBe('.bashrc');
    expect(filenameFromDisposition('attachment; filename="C:\\\\Users\\\\x\\\\a.pdf"')).toBe('a.pdf');
    expect(filenameFromDisposition('attachment')).toBeUndefined();
    expect(filenameFromDisposition(undefined)).toBeUndefined();
  });

  it('cada formato dice qué es', () => {
    expect([docFamily('pptx'), docFamily('pdf'), docFamily('odt'), docFamily('xlsx')]).toEqual(['slides', 'pdf', 'text', 'sheet']);
    expect(docKindLabel('pptx')).toBe('Presentación · PowerPoint');
    expect(docKindLabel('key')).toBe('Presentación · Keynote');
    expect(docKindLabel('pdf')).toBe('Documento PDF');
    expect(docKindLabel('xls')).toBe('Hoja de cálculo · Excel');
    // En la fila, una palabra; de un PDF nada, que ya lo dice su etiqueta.
    expect(docFamilyLabel('pptx')).toBe('Presentación');
    expect(docFamilyLabel('odt')).toBe('Documento');
    expect(docFamilyLabel('xlsx')).toBe('Hoja de cálculo');
    expect(docFamilyLabel('pdf')).toBe('');
    expect(docBadge('ppsx')).toBe('PPSX');
  });
});

describe('visores incrustados', () => {
  it('saca el documento que enseña un visor', () => {
    expect(unwrapViewer('https://academia.test/pdfjs/web/viewer.html?file=%2Fmaterial%2Ftema-1.pdf')).toBe(
      'https://academia.test/material/tema-1.pdf',
    );
    expect(unwrapViewer('https://docs.google.com/viewer?url=https%3A%2F%2Fcdn.test%2Fa%2Ftema.pptx&embedded=true')).toBe(
      'https://cdn.test/a/tema.pptx',
    );
    expect(unwrapViewer('https://view.officeapps.live.com/op/embed.aspx?src=https%3A%2F%2Fcdn.test%2Ftema.docx')).toBe(
      'https://cdn.test/tema.docx',
    );
  });

  it('solo si lo que lleva dentro es un documento por http', () => {
    expect(unwrapViewer('https://academia.test/viewer.html?file=/material/video.mp4')).toBeNull();
    expect(unwrapViewer('https://academia.test/viewer.html?file=javascript:alert(1)//a.pdf')).toBeNull();
    expect(unwrapViewer('https://academia.test/viewer.html?file=file:///etc/passwd.pdf')).toBeNull();
    expect(unwrapViewer('https://academia.test/clase/3?tab=apuntes')).toBeNull();
    expect(unwrapViewer('nada')).toBeNull();
  });
});

describe('documentos de Google', () => {
  const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcd';

  it('una presentación se puede guardar como PDF o como PowerPoint', () => {
    const specs = docSpecs({ url: `https://docs.google.com/presentation/d/${ID}/edit#slide=id.p` });
    expect(specs.map((s) => [s.format, s.url])).toEqual([
      ['pdf', `https://docs.google.com/presentation/d/${ID}/export/pdf`],
      ['pptx', `https://docs.google.com/presentation/d/${ID}/export/pptx`],
    ]);
    expect(new Set(specs.map((s) => s.group)).size).toBe(1);
    expect(specs[0]!.label).toBe('Presentación de Google');
  });

  it('un documento y una hoja, cada uno con sus formatos', () => {
    expect(docSpecs({ url: `https://docs.google.com/document/d/${ID}/preview` }).map((s) => s.format)).toEqual(['pdf', 'docx']);
    expect(docSpecs({ url: `https://docs.google.com/spreadsheets/d/${ID}/edit?gid=0` }).map((s) => s.format)).toEqual(['xlsx', 'pdf']);
    expect(docSpecs({ url: `https://docs.google.com/presentation/d/${ID}/embed`, label: 'Tema 4' })[0]!.label).toBe('Tema 4');
  });

  it('solo docs.google.com por https y con un identificador de verdad', () => {
    expect(isGoogleDoc(`https://docs.google.com/presentation/d/${ID}/edit`)).toBe(true);
    for (const url of [
      `http://docs.google.com/presentation/d/${ID}/edit`,
      `https://docs.google.com.evil.test/presentation/d/${ID}/edit`,
      `https://evil.test/docs.google.com/presentation/d/${ID}/edit`,
      'https://docs.google.com/presentation/d/e/2PACX-publicada/pub',
      'https://docs.google.com/presentation/u/0/',
      `https://docs.google.com/forms/d/${ID}/edit`,
    ]) {
      expect(isGoogleDoc(url), url).toBe(false);
      expect(docSpecs({ url }), url).toEqual([]);
    }
  });
});

describe('docSpecs', () => {
  it('el formato sale de la dirección, nunca de quien la manda', () => {
    expect(docSpecs({ url: 'https://academia.test/material/tema.pdf', label: '  Tema 1:\n  redes  ' })).toEqual([
      { url: 'https://academia.test/material/tema.pdf', format: 'pdf', label: 'Tema 1: redes' },
    ]);
    expect(docSpecs({ url: 'https://academia.test/visor.html?file=tema.pptx' })).toEqual([
      { url: 'https://academia.test/tema.pptx', format: 'pptx' },
    ]);
    expect(docSpecs({ url: 'https://academia.test/clase/3' })).toEqual([]);
    expect(docSpecs({ url: 'javascript:alert(1)//a.pdf' })).toEqual([]);
    expect(docSpecs({ url: 'https://academia.test/a.pdf', label: 'x'.repeat(500) })[0]!.label).toHaveLength(160);
  });
});

describe('cómo se llama un documento', () => {
  it('lo que dice el enlace, si dice algo', () => {
    expect(docTitle({ url: 'https://cdn.test/f/8812.pdf', label: 'Tema 3: Redes y subredes' })).toBe('Tema 3: Redes y subredes');
    expect(docTitle({ url: 'https://cdn.test/f/8812.pdf', label: 'Apuntes finales.pdf' })).toBe('Apuntes finales');
  });

  it('si el enlace solo dice «Descargar», el nombre del archivo', () => {
    for (const label of ['Descargar', 'PDF', 'aquí', 'Download', 'Ver', '', undefined]) {
      expect(docTitle({ url: 'https://cdn.test/f/tema-3_redes%20IPv4.pptx', label }), String(label)).toBe('tema 3 redes IPv4');
    }
  });

  it('y si tampoco, el título de la página', () => {
    expect(docTitle({ url: 'https://docs.google.com/presentation/d/abc/export/pdf', label: 'Descargar' }, 'Clase 7 · Cifrado')).toBe(
      'Clase 7 · Cifrado',
    );
    expect(docTitle({ url: 'https://cdn.test/f/8812.pdf' }, 'Clase 7')).toBe('Clase 7');
    expect(docTitle({ url: 'https://cdn.test/f/8812.pdf' })).toBe('8812');
    expect(docTitle({ url: 'https://cdn.test/' })).toBe('documento');
  });
});

describe('documentos en el estado de la pestaña', () => {
  const doc = (url: string, extra: Partial<Candidate> = {}): Candidate => ({
    ...docCandidate({ url, format: docFromUrl(url) ?? 'pdf' }, 0, 'dom', 1),
    ...extra,
  });
  const video = (url: string): Candidate => ({ id: candidateId('hls', url), kind: 'hls', url, frameId: 0, source: 'network', detectedAt: 1 });

  it('tienen su propia lista: no cuentan como vídeos ni los baja el gesto', () => {
    let s = addCandidate(emptyTab('https://academia.test/clase/1'), video('https://cdn.test/v/master.m3u8'));
    s = addCandidate(s, doc('https://academia.test/material/tema.pdf'));
    s = addCandidate(s, doc('https://academia.test/material/tema.pptx'));
    expect(visibleCandidates(s).map((c) => c.kind)).toEqual(['hls']);
    expect(visibleDocs(s).map((e) => e.options[0]!.format)).toEqual(['pdf', 'pptx']);
    expect(kindLabel(visibleDocs(s)[1]!.options[0]!)).toBe('Presentación · PowerPoint');
    // Con un solo vídeo y dos documentos, el gesto no duda: baja el vídeo.
    expect(pickQuick(s, { frameId: 0 })).toMatchObject({ kind: 'one', candidate: { kind: 'hls' } });
    // Y sin vídeos, no se pone a bajar documentos.
    const only = addCandidate(emptyTab('https://academia.test/clase/1'), doc('https://academia.test/a.pdf'));
    expect(pickQuick(only, { frameId: 0 }).kind).toBe('none');
  });

  it('cada lista tiene su tope: un temario con muchos PDF no echa a los vídeos, ni al revés', () => {
    let s = emptyTab('https://academia.test/temario');
    for (let i = 0; i < MAX_DOCS + 20; i++) s = addCandidate(s, doc(`https://academia.test/material/tema-${i}.pdf`));
    expect(visibleDocs(s)).toHaveLength(MAX_DOCS);
    s = addCandidate(s, video('https://cdn.test/v/master.m3u8'));
    expect(visibleCandidates(s)).toHaveLength(1);

    let noisy = emptyTab('https://academia.test/clase');
    for (let i = 0; i < MAX_CANDIDATES + 5; i++) noisy = addCandidate(noisy, video(`https://cdn.test/v/${i}.m3u8`));
    noisy = addCandidate(noisy, doc('https://academia.test/a.pdf'));
    expect(visibleCandidates(noisy)).toHaveLength(MAX_CANDIDATES);
    expect(visibleDocs(noisy)).toHaveLength(1);
  });

  it('el mismo documento visto en un enlace y en la red es uno solo, con el nombre del enlace', () => {
    const url = 'https://academia.test/material/t3_v2_final.pdf';
    let s = addCandidate(emptyTab('https://academia.test/clase/1'), doc(url, { label: 'Tema 3: Redes' }));
    s = addCandidate(s, { ...doc(url, { label: 't3_v2_final.pdf' }), source: 'network', size: 2048, contentType: 'application/pdf' });
    expect(visibleDocs(s)).toHaveLength(1);
    expect(visibleDocs(s)[0]!.options[0]).toMatchObject({ source: 'network', size: 2048, label: 'Tema 3: Redes' });

    // En el otro orden, igual: la red llega antes y el enlace aporta su texto.
    let t = addCandidate(emptyTab('https://academia.test/clase/1'), { ...doc(url, { label: 't3_v2_final.pdf' }), source: 'network', size: 2048 });
    t = addCandidate(t, doc(url, { label: 'Tema 3: Redes' }));
    expect(visibleDocs(t)[0]!.options[0]).toMatchObject({ source: 'network', size: 2048, label: 'Tema 3: Redes' });
    // Volver a declararlo no cambia nada (mismo objeto: no hay que guardar).
    expect(addCandidate(t, doc(url, { label: 'Tema 3: Redes' }))).toBe(t);
  });

  it('primero el que se está viendo y luego los enlaces, en su orden', () => {
    let s = emptyTab('https://academia.test/clase/1');
    s = setFrame(s, 0, SCAN, [doc('https://academia.test/b.pdf'), doc('https://academia.test/a.pdf')]);
    s = addCandidate(s, { ...doc('https://cdn.test/visto.pdf'), source: 'network', detectedAt: 99 });
    expect(visibleDocs(s).map((e) => e.options[0]!.url)).toEqual([
      'https://cdn.test/visto.pdf',
      'https://academia.test/b.pdf',
      'https://academia.test/a.pdf',
    ]);
    // Un frame que deja de declarar un enlace lo retira; lo visto en la red se queda.
    s = setFrame(s, 0, SCAN, [doc('https://academia.test/a.pdf')]);
    expect(visibleDocs(s).map((e) => e.options[0]!.url)).toEqual(['https://cdn.test/visto.pdf', 'https://academia.test/a.pdf']);
  });

  it('una presentación de Google abierta en la pestaña sale de la dirección, en una sola fila con dos formatos', () => {
    const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcd';
    const s = withPageCandidate(emptyTab(`https://docs.google.com/presentation/d/${id}/edit`), 5);
    const docs = visibleDocs(s);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.options.map((c) => [c.format, c.source])).toEqual([
      ['pdf', 'page'],
      ['pptx', 'page'],
    ]);
    expect(withPageCandidate(s, 6)).toBe(s);
    // Al irse a otra página, desaparecen.
    expect(visibleDocs(withPageCandidate({ ...s, pageUrl: 'https://academia.test/' }, 7))).toEqual([]);
    // Un escaneo del DOM no los borra.
    expect(visibleDocs(setFrame(s, 0, SCAN, []))).toHaveLength(1);
  });

  it('una página cuya dirección acaba en .pdf no se da por documento sin haberla visto en la red', () => {
    expect(visibleDocs(withPageCandidate(emptyTab('https://academia.test/apuntes.pdf'), 1))).toEqual([]);
  });

  it('al cambiar de dirección todo empieza de cero, salvo el PDF que resulta ser la página nueva', () => {
    const opened = 'https://academia.test/material/tema.pdf';
    let s: TabState = addCandidate(emptyTab('https://academia.test/clase/1'), video('https://cdn.test/v/master.m3u8'));
    s = addCandidate(s, doc('https://academia.test/otro.pdf'));
    // La respuesta del PDF llega antes que el aviso de que la pestaña cambió de dirección.
    s = addCandidate(s, { ...doc(opened), source: 'network', contentType: 'application/pdf', size: 4096 });
    const next = resetTab(s, `${opened}#page=2`, 10);
    expect(next.pageUrl).toBe(`${opened}#page=2`);
    expect(next.candidates.map((c) => c.url)).toEqual([opened]);
    expect(next.frames).toEqual({});

    // Uno que solo estaba enlazado, o que cargó un iframe, no se arrastra.
    expect(resetTab(s, 'https://academia.test/otro.pdf', 10).candidates).toEqual([]);
    const framed = addCandidate(emptyTab('https://academia.test/clase/1'), { ...doc(opened), source: 'network', frameId: 3 });
    expect(resetTab(framed, opened, 10).candidates).toEqual([]);
    expect(resetTab(s, 'https://academia.test/clase/2', 10).candidates).toEqual([]);
  });

  it('el diagnóstico los cuenta sin enseñar ni la dirección entera ni el texto del enlace', () => {
    let s = addCandidate(emptyTab('https://academia.test/clase/1'), doc('https://cdn.test/u/3f2a9c1e77aa4b1e9d10/tema.pdf?token=SECRETO', { label: 'Examen de Ana García' }));
    s = withPageCandidate({ ...s, pageUrl: 'https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit' }, 1);
    const text = buildDiagnostic(s, { version: '0.3.0', userAgent: 'Firefox/161.0' });
    expect(text).toContain('Documentos: 2');
    expect(text).toContain('- PDF/PPTX · la propia página · https://docs.google.com/presentation/d/<oculto>/export/pdf');
    expect(text).toContain('- PDF · visto en el DOM · https://cdn.test/u/<oculto>/tema.pdf?…');
    expect(text).not.toContain('SECRETO');
    expect(text).not.toContain('Ana García');
    expect(text).toContain('Candidatos: 0');
  });
});
