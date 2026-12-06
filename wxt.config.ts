import { resolve } from 'node:path';
import { defineConfig } from 'wxt';

// Firefox es el navegador principal; Chromium se mantiene porque comparte todo
// el código. Los dos con Manifest V3.

// Chromium: clave pública que fija el ID a okcdcncjnldkeeendajakbbhladbbghg.
// Firefox: el ID se declara tal cual en `gecko.id`.
// El ayudante nativo autoriza exactamente esos dos IDs, así que no los cambies:
// habría que reinstalarlo.
const CHROMIUM_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmZHagwtimgdHJNC+t0XS6J6owJ9qnwO9E+XPET8YIuBkSX+/jRjW0D83UR5Ty5gi5VqxvQgJXt2ymB8FWKS4tQRSJDxhz7rk7VBFz+qJW6otbr/1dWRlMf9wm7oDKq9z1HxIPhqz5aWa47eDRIoxoGmsIunvPgZ1wuT16sZm8O0Y3T/6uZrKtI+iTeKSQYP3oEgGZv71FmwAW8a6CydNYhGn5XEIhE1ejPbOCOEDRglJqLNZOe8K11Lmb6+GAxCVuVYkXvBN0nE8qIwfoosdF4IjZMFRuH3zWpDw+tf803vsx/C4v0ZNi+BrcEWuD6LaL9RaP5fxAaHBG3+sHJs1cwIDAQAB';
const FIREFOX_ID = 'offloader@offloader.local';

// Política de contenido de las páginas de la extensión (popup y background).
// Solo código y estilos empaquetados; nada en línea, nada remoto, nada de eval.
// `connect-src` queda abierto a http(s) porque el background relee manifiestos
// de vídeo, que pueden estar en cualquier dominio.
const STRICT_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  'connect-src http: https:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export default defineConfig({
  manifestVersion: 3,
  manifest: ({ browser, mode }) => ({
    name: 'Offloader',
    description: 'Descarga el vídeo que estás viendo, y las presentaciones y documentos de la página, para tenerlos offline.',
    // La misma dirección que PROJECT_URL en lib/hints.ts: de ahí sale el ayudante.
    homepage_url: 'https://github.com/naelserin1/offloader',
    // Solo lo que se usa. Añade un permiso cuando haya código que lo necesite, no antes.
    permissions: ['webRequest', 'storage', 'nativeMessaging', 'cookies', 'scripting'],
    host_permissions: ['<all_urls>'],
    // Nunca en ventanas privadas: lo que se navega ahí no se observa ni se guarda.
    incognito: 'not_allowed',
    action: { default_title: 'Offloader' },
    commands: {
      'toggle-power': {
        suggested_key: { default: 'Alt+Shift+O' },
        description: 'Encender o apagar Offloader',
      },
    },
    // En desarrollo WXT necesita su propio servidor y scripts; se deja su política.
    ...(mode === 'production' ? { content_security_policy: { extension_pages: STRICT_CSP } } : {}),
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: FIREFOX_ID,
              // 140 es la primera versión que enseña la declaración de datos al instalar.
              strict_min_version: '140.0',
              // Offloader no manda nada a ningún servidor, pero para Mozilla también
              // es "transmisión de datos" lo que se le pasa a un programa nativo.
              // Al descargar, el ayudante recibe la dirección de la página
              // (browsingActivity) y la del vídeo con sus cabeceras y cookies
              // (websiteContent). Firefox lo enseña antes de instalar. Si cambia
              // lo que se le pasa al ayudante, revisa esta lista y docs/amo/.
              data_collection_permissions: { required: ['browsingActivity', 'websiteContent'] },
            },
          },
        }
      : { key: CHROMIUM_KEY }),
  }),
  // Sin minificar: el paquete pesa poco y quien lo revise en Mozilla (o cualquiera
  // que abra el .xpi) puede leerlo y compararlo con las fuentes.
  // `attachDebugInfo: 'none'` quita los comentarios `// <módulo>` que el
  // empaquetador pone al no minificar: el de los puntos de entrada lleva la ruta
  // absoluta de esta carpeta, que delata al usuario del equipo y hace que el
  // paquete salga distinto en cada máquina (Mozilla exige que salga idéntico).
  vite: () => ({
    build: {
      minify: false,
      rolldownOptions: { experimental: { attachDebugInfo: 'none' } },
    },
  }),
  zip: {
    // `wxt zip -b firefox` genera también el paquete de fuentes que pide Mozilla.
    // WXT no mira .gitignore: mete todo lo que no sea oculto. Aquí se quita lo que
    // no hace falta para compilar y, sobre todo, lo que no debe salir del equipo
    // (la clave privada de Chromium). Tras tocar esto, lista el zip y compruébalo.
    excludeSources: [
      '**/*.pem',
      '**/__pycache__/**',
      'CLAUDE.md',
      'docs/**',
      'scripts/**',
      'test/**',
      'vitest.config.ts',
    ],
  },
  webExt: {
    binaries: { firefox: '/usr/bin/firefox', chrome: '/usr/bin/chromium' },
    // Perfiles de desarrollo persistentes: conservan las sesiones entre arranques
    // y son donde el ayudante nativo se registra para `npm run dev`.
    // El de Firefox tiene que ser una ruta absoluta a una carpeta que ya exista
    // (la crea `predev`): con una relativa, web-ext no llega a conectar.
    firefoxProfile: resolve('.dev-profile-firefox'),
    chromiumProfile: '.dev-profile',
    keepProfileChanges: true,
  },
});
