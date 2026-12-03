import type { ToastState } from '../types';

/**
 * Aviso que Offloader pinta dentro de la página (abajo a la derecha) para las
 * descargas lanzadas con Alt + doble clic.
 *
 * Vive en un shadow root cerrado: los estilos de la página no le afectan y la
 * página no puede leer lo que dice. Todo el aspecto se pone por CSSOM
 * (`style.setProperty`), sin `<style>` ni atributos `style` en HTML, para que
 * funcione también en páginas con una política de contenido estricta. El texto
 * entra siempre por `textContent`.
 */

const ACTIVE: ReadonlyArray<ToastState['state']> = ['starting', 'downloading', 'processing'];
const HIDE_AFTER_MS = 8000;
const HIDE_ERROR_AFTER_MS = 14000;

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

interface Palette {
  surface: string;
  fg: string;
  muted: string;
  line: string;
  brand: string;
  accent: string;
  ok: string;
  warn: string;
}

const LIGHT: Palette = {
  surface: '#ffffff',
  fg: '#1f2933',
  muted: '#64748b',
  line: '#e5e7eb',
  brand: '#0f766e',
  accent: '#0f766e',
  ok: '#15803d',
  warn: '#b45309',
};

const DARK: Palette = {
  surface: '#1b2433',
  fg: '#f1f5f9',
  muted: '#9aa5b8',
  line: '#2e3a4d',
  brand: '#0f766e',
  accent: '#2dd4bf',
  ok: '#4ade80',
  warn: '#fbbf24',
};

function css(node: HTMLElement, styles: Record<string, string>): void {
  for (const [property, value] of Object.entries(styles)) node.style.setProperty(property, value);
}

function box(tag: 'div' | 'button' | 'span', styles: Record<string, string>, text?: string): HTMLElement {
  const node = document.createElement(tag);
  css(node, { 'box-sizing': 'border-box', margin: '0', padding: '0', 'font-family': FONT, ...styles });
  if (text !== undefined) node.textContent = text;
  return node;
}

export interface Toaster {
  show(toast: ToastState): void;
  destroy(): void;
}

export function createToaster(onCancel: (jobId: string) => void): Toaster {
  let host: HTMLElement | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let parts:
    | { title: HTMLElement; text: HTMLElement; track: HTMLElement; fill: HTMLElement; cancel: HTMLElement; rail: HTMLElement }
    | undefined;
  let palette = LIGHT;
  let current: ToastState | undefined;

  function build(): void {
    palette = matchMedia('(prefers-color-scheme: dark)').matches ? DARK : LIGHT;

    host = document.createElement('div');
    host.setAttribute('data-offloader-toast', '');
    css(host, {
      all: 'initial',
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      'z-index': '2147483647',
      display: 'block',
    });
    const shadow = host.attachShadow({ mode: 'closed' });

    const card = box('div', {
      position: 'relative',
      width: '300px',
      'max-width': 'calc(100vw - 32px)',
      padding: '11px 12px 12px 16px',
      background: palette.surface,
      color: palette.fg,
      border: `1px solid ${palette.line}`,
      'border-radius': '8px',
      'box-shadow': '0 6px 24px rgba(0, 0, 0, 0.22)',
      'font-size': '13px',
      'line-height': '1.4',
      overflow: 'hidden',
    });
    card.setAttribute('role', 'status');

    // Franja del color de la marca; cambia con el estado.
    const rail = box('div', { position: 'absolute', left: '0', top: '0', bottom: '0', width: '4px', background: palette.brand });

    const head = box('div', { display: 'flex', 'align-items': 'baseline', 'justify-content': 'space-between', gap: '8px' });
    const title = box('div', {
      'font-weight': '600',
      'min-width': '0',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    });
    const close = box('button', {
      flex: 'none',
      border: '0',
      background: 'transparent',
      color: palette.muted,
      'font-size': '16px',
      'line-height': '1',
      cursor: 'pointer',
      padding: '0 2px',
    }, '×');
    close.setAttribute('aria-label', 'Cerrar el aviso de Offloader');
    close.addEventListener('click', hide);
    head.append(title, close);

    const text = box('div', { 'margin-top': '2px', color: palette.muted, 'font-size': '12px', 'overflow-wrap': 'anywhere' });

    const track = box('div', {
      height: '5px',
      'margin-top': '9px',
      background: palette.line,
      'border-radius': '999px',
      overflow: 'hidden',
      display: 'none',
    });
    const fill = box('div', { height: '100%', width: '0%', background: palette.accent, 'border-radius': '999px', transition: 'width 0.25s' });
    track.append(fill);

    const cancel = box('button', {
      'margin-top': '8px',
      border: '0',
      background: 'transparent',
      color: palette.accent,
      'font-size': '12px',
      cursor: 'pointer',
      display: 'none',
    }, 'Cancelar');
    cancel.addEventListener('click', () => {
      if (current?.jobId) onCancel(current.jobId);
    });

    card.append(rail, head, text, track, cancel);
    shadow.append(card);
    parts = { title, text, track, fill, cancel, rail };
  }

  function hide(): void {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    host?.remove();
    current = undefined;
  }

  function show(toast: ToastState): void {
    if (!host || !parts) build();
    const view = parts!;
    const element = host!;
    current = toast;

    const active = ACTIVE.includes(toast.state);
    element.dataset.state = toast.state;
    view.title.textContent = toast.title;
    view.text.textContent = toast.text;
    view.text.style.setProperty('color', toast.state === 'error' ? palette.warn : toast.state === 'done' ? palette.ok : palette.muted);
    view.rail.style.setProperty('background', toast.state === 'error' ? palette.warn : toast.state === 'done' ? palette.ok : palette.brand);

    view.track.style.setProperty('display', active ? 'block' : 'none');
    view.fill.style.setProperty('width', `${toast.percent ?? (toast.state === 'starting' ? 4 : 100)}%`);
    view.cancel.style.setProperty('display', active && toast.jobId ? 'inline-block' : 'none');

    // En pantalla completa solo se pinta lo que cuelga del elemento a pantalla completa.
    const parent = document.fullscreenElement ?? document.documentElement;
    if (element.parentNode !== parent) parent.append(element);

    clearTimeout(hideTimer);
    hideTimer = active ? undefined : setTimeout(hide, toast.state === 'error' ? HIDE_ERROR_AFTER_MS : HIDE_AFTER_MS);
  }

  return { show, destroy: hide };
}
