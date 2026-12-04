# Offloader — build instructions for reviewers

This package contains the complete source of the Offloader Firefox extension.
The extension is written in TypeScript and bundled with [WXT](https://wxt.dev)
(Vite). The bundle is **not minified** and contains no third-party runtime
library: every npm package in `package.json` is a build or test tool.

## Environment

Built and verified with:

| Tool             | Version                     |
| ---------------- | --------------------------- |
| Operating system | Linux x86_64 (Arch-based)   |
| Node.js          | 26.14.0                     |
| npm              | 11.21.3                     |

Nothing else is needed: no global packages, no environment variables, no `.env`
file. All dependencies are pinned in `package-lock.json` and are downloaded
from the npm registry by `npm ci`.

Other Node.js versions supported by Vite 8 are expected to work, but the build
has only been verified with the versions above.

## Build

```bash
npm ci
npm run zip
```

`npm ci` also runs `wxt prepare` (the `postinstall` script), which generates
type declarations under `.wxt/`.

`npm run zip` runs `wxt zip -b firefox` and produces:

- `.output/firefox-mv3/` — the unpacked extension
- `.output/offloader-<version>-firefox.zip` — the package submitted to AMO
- `.output/offloader-<version>-sources.zip` — this source package

The result is reproducible: extracting the sources ZIP into another directory
and running the two commands above yields files identical to the submitted
package.

## Layout

| Path                 | Contents                                                                   |
| -------------------- | -------------------------------------------------------------------------- |
| `wxt.config.ts`      | Manifest (permissions, CSP, `browser_specific_settings`) and build options |
| `entrypoints/`       | Background script, content script, popup and options page                  |
| `lib/`               | Detection, download bookkeeping, security rules, UI helpers                |
| `public/`, `assets/` | Icons (PNG) and their SVG sources                                          |
| `host/`              | The optional native messaging application (see below)                      |

Comments and UI strings are in Spanish; identifiers are in English.

## Native messaging application

`host/offloader_host.py` is the companion application the extension talks to
through native messaging (`com.offloader.host`). It is **not** part of the
extension package: users install it separately with `host/install.py` (through
the `host/install.sh` or `host\install.bat` wrappers), on Linux, macOS or
Windows. It is included here so that what it does with the data it receives can
be reviewed.

- Python 3.9+, standard library only.
- Runs `yt-dlp` as a subprocess (argument list, never a shell); on Linux, inside
  a bubblewrap sandbox when available.
- Receives, per download: the media URL, a file name, three request headers
  (`Referer`, `Origin`, `User-Agent`), the cookies needed for that URL, and the
  user's choices (quality cap, video or audio only, container, subtitle
  languages). Cookies are written to a `0600` file in a user-only directory
  (`$XDG_RUNTIME_DIR` on Linux, the user's temporary directory on macOS and
  Windows) and deleted before the download is reported as finished.
- Makes no network connection of its own; only `yt-dlp` contacts the site the
  video comes from.

The extension itself sends nothing to any remote server.
