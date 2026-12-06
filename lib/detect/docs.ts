import type { Candidate, DocFormat, DocLink } from '../types';
import { extensionOf } from './classify';

/**
 * Presentaciones y documentos: qué es uno, cómo se llama y de dónde se baja.
 * Todo sale de la dirección y de las cabeceras; nunca se pide nada para averiguarlo.
 * Lo que se guarda se comprueba después en el ayudante, por cómo empieza el archivo.
 */

export type DocFamily = 'slides' | 'pdf' | 'text' | 'sheet';

interface FormatInfo {
  family: DocFamily;
  /** Nombre del programa o del formato, para la lista. */
  label: string;
}

/** Ningún formato con macros (pptm, docm, xlsm) ni comprimidos: solo lo que se abre para leer. */
const FORMATS: Record<DocFormat, FormatInfo> = {
  pdf: { family: 'pdf', label: 'PDF' },
  pptx: { family: 'slides', label: 'PowerPoint' },
  ppt: { family: 'slides', label: 'PowerPoint' },
  ppsx: { family: 'slides', label: 'PowerPoint' },
  pps: { family: 'slides', label: 'PowerPoint' },
  odp: { family: 'slides', label: 'OpenDocument' },
  key: { family: 'slides', label: 'Keynote' },
  docx: { family: 'text', label: 'Word' },
  doc: { family: 'text', label: 'Word' },
  odt: { family: 'text', label: 'OpenDocument' },
  xlsx: { family: 'sheet', label: 'Excel' },
  xls: { family: 'sheet', label: 'Excel' },
  ods: { family: 'sheet', label: 'OpenDocument' },
};

const FAMILY_NAMES: Record<DocFamily, string> = {
  slides: 'Presentación',
  pdf: 'Documento PDF',
  text: 'Documento',
  sheet: 'Hoja de cálculo',
};

export const isDocFormat = (value: unknown): value is DocFormat =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(FORMATS, value);

export const docFamily = (format: DocFormat): DocFamily => FORMATS[format].family;

/** "Presentación · PowerPoint", "Documento PDF". */
export function docKindLabel(format: DocFormat): string {
  const info = FORMATS[format];
  return info.family === 'pdf' ? FAMILY_NAMES.pdf : `${FAMILY_NAMES[info.family]} · ${info.label}`;
}

/**
 * Qué clase de documento es, en una palabra, para la línea de datos de la fila:
 * "Presentación", "Hoja de cálculo". De un PDF no se dice nada: ya lo dice su etiqueta.
 */
export function docFamilyLabel(format: DocFormat): string {
  const family = FORMATS[format].family;
  return family === 'pdf' ? '' : FAMILY_NAMES[family];
}

/** Lo que va en la etiqueta de la fila y en las teclas de formato: "PDF", "PPTX". */
export const docBadge = (format: DocFormat): string => format.toUpperCase();

const TYPE_FORMATS: Record<string, DocFormat> = {
  'application/pdf': 'pdf',
  'application/x-pdf': 'pdf',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.presentationml.slideshow': 'ppsx',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/vnd.apple.keynote': 'key',
  'application/x-iwork-keynote-sffkey': 'key',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
};

/** Tipos que no dicen qué es el archivo: entonces manda su extensión. */
const OPAQUE_TYPES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
  'application/download',
  'application/x-download',
  'application/force-download',
]);

/** Variantes que comparten tipo de contenido: ahí la extensión afina. */
const SIBLINGS: ReadonlyArray<readonly DocFormat[]> = [
  ['ppt', 'pps'],
  ['pptx', 'ppsx'],
];

const MAX_LABEL = 160;

function parseHttp(url: string, base?: string): URL | null {
  try {
    const parsed = new URL(url, base);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Formato según la extensión de la ruta. La query no cuenta: `ver.php?f=a.pdf` es una página. */
export function docFromUrl(url: string): DocFormat | null {
  const parsed = parseHttp(url);
  if (!parsed) return null;
  const ext = extensionOf(parsed.pathname);
  return isDocFormat(ext) ? ext : null;
}

/** Nombre de archivo de una cabecera `Content-Disposition`, sin carpetas. */
export function filenameFromDisposition(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const extended = value.match(/filename\*\s*=\s*(?:UTF-8|ISO-8859-1)?''([^;]+)/i)?.[1];
  const plain = value.match(/filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i);
  const raw = extended ? decode(extended.trim()) : (plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim());
  if (!raw) return undefined;
  const name = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1).trim();
  return name ? name.slice(0, MAX_LABEL) : undefined;
}

export interface DocResponse {
  url: string;
  contentType?: string;
  /** Cabecera `Content-Disposition`, si la hay. */
  disposition?: string;
}

/**
 * ¿Es un documento esta respuesta, y de qué tipo? Manda el tipo de contenido; si
 * no dice nada, la extensión del nombre. Una página web cuya dirección acaba en
 * `.pdf` no lo es.
 */
export function classifyDoc(info: DocResponse): DocFormat | null {
  const parsed = parseHttp(info.url);
  if (!parsed) return null;
  const type = (info.contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const fileExt = extensionOf(`/${filenameFromDisposition(info.disposition) ?? ''}`);
  const urlExt = extensionOf(parsed.pathname);
  const byName = isDocFormat(fileExt) ? fileExt : isDocFormat(urlExt) ? urlExt : null;

  const byType = TYPE_FORMATS[type];
  if (byType) {
    const refined = byName && SIBLINGS.some((group) => group.includes(byType) && group.includes(byName));
    return refined ? byName : byType;
  }
  return OPAQUE_TYPES.has(type) ? byName : null;
}

/** Parámetros con los que los visores reciben el documento que enseñan. */
const VIEWER_PARAMS = ['file', 'url', 'src', 'pdf', 'doc', 'document'];

/**
 * Un visor incrustado (el de PDF del navegador, el de Google, el de Office…)
 * lleva en su dirección la del documento que enseña. Devuelve esa dirección si
 * acaba en una extensión de documento; `null` si no es un visor.
 */
export function unwrapViewer(url: string): string | null {
  const parsed = parseHttp(url);
  if (!parsed) return null;
  for (const name of VIEWER_PARAMS) {
    const value = parsed.searchParams.get(name);
    if (!value) continue;
    const inner = parseHttp(value, parsed.href);
    if (inner && docFromUrl(inner.href)) return inner.href;
  }
  return null;
}

const GOOGLE_DOC = /^https:\/\/docs\.google\.com\/(presentation|document|spreadsheets)\/d\/([\w-]{20,})(?:[/?#]|$)/;

interface GoogleKind {
  name: string;
  exports: Array<{ format: DocFormat; path: string }>;
}

const GOOGLE_KINDS: Record<string, GoogleKind> = {
  presentation: {
    name: 'Presentación de Google',
    exports: [
      { format: 'pdf', path: '/export/pdf' },
      { format: 'pptx', path: '/export/pptx' },
    ],
  },
  document: {
    name: 'Documento de Google',
    exports: [
      { format: 'pdf', path: '/export?format=pdf' },
      { format: 'docx', path: '/export?format=docx' },
    ],
  },
  spreadsheets: {
    name: 'Hoja de cálculo de Google',
    exports: [
      { format: 'xlsx', path: '/export?format=xlsx' },
      { format: 'pdf', path: '/export?format=pdf' },
    ],
  },
};

/** ¿Es la dirección de una presentación, un documento o una hoja de Google? */
export const isGoogleDoc = (url: string): boolean => GOOGLE_DOC.test(url);

/** Lo que hace falta para montar un candidato de documento, sin el frame ni la hora. */
export interface DocSpec {
  url: string;
  format: DocFormat;
  label?: string;
  group?: string;
}

function cleanLabel(label: string | undefined): string | undefined {
  const text = (label ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, MAX_LABEL) : undefined;
}

/**
 * Los documentos que hay detrás de una dirección: ella misma si acaba en una
 * extensión de documento, lo que enseña un visor, o las formas de exportar un
 * documento de Google. Vacío si no es nada de eso. El formato sale siempre de
 * la dirección, nunca de lo que diga quien la manda.
 */
export function docSpecs(link: DocLink): DocSpec[] {
  const parsed = parseHttp(link.url);
  if (!parsed) return [];
  const label = cleanLabel(link.label);
  const url = parsed.href;

  const direct = docFromUrl(url);
  if (direct) return [{ url, format: direct, ...(label ? { label } : {}) }];

  const inner = unwrapViewer(url);
  const wrapped = inner ? docFromUrl(inner) : null;
  if (inner && wrapped) return [{ url: inner, format: wrapped, ...(label ? { label } : {}) }];

  const google = url.match(GOOGLE_DOC);
  const kind = google ? GOOGLE_KINDS[google[1]!] : undefined;
  if (google && kind) {
    const base = `https://docs.google.com/${google[1]}/d/${google[2]}`;
    const group = `google:${google[1]}:${google[2]}`;
    return kind.exports.map((item) => ({ url: base + item.path, format: item.format, label: label ?? kind.name, group }));
  }
  return [];
}

/** Textos de enlace que no dicen de qué trata el documento. */
const GENERIC_LABEL =
  /^(descargar?|descarga|download|ver|abrir|open|view|aqu[ií]|here|pdf|ppt|pptx|doc|docx|enlace|link|archivo|file|documento|presentaci[oó]n|diapositivas|slides|clic|click|export|pub|viewer|index)$/i;

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && isDocFormat(name.slice(dot + 1).toLowerCase()) ? name.slice(0, dot) : name;
}

const meaningful = (text: string): boolean => text.length >= 3 && /\p{L}/u.test(text) && !GENERIC_LABEL.test(text);

/**
 * Título de un documento: lo que dice el sitio, si dice algo; si no, el nombre
 * del archivo en su dirección; si tampoco, `fallback` (el título de la página).
 * Es lo que se enseña en la lista y el nombre con el que se guarda.
 */
export function docTitle(candidate: Pick<Candidate, 'url' | 'label'>, fallback = ''): string {
  const label = stripExtension(cleanLabel(candidate.label) ?? '').trim();
  if (meaningful(label)) return label;

  const parsed = parseHttp(candidate.url);
  const last = parsed?.pathname.split('/').filter(Boolean).pop() ?? '';
  const fromUrl = stripExtension(decode(last)).replace(/[-_+]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (meaningful(fromUrl)) return fromUrl;

  return fallback.trim() || label || fromUrl || 'documento';
}
