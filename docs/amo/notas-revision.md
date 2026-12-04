# Notas para quien revise el complemento

Texto para el campo "Notes for Reviewers" del envío. Va en inglés, que es el idioma de trabajo de la revisión. Pégalo desde la raya.

---

Offloader detects the video playing in the current tab and downloads it for offline viewing through a local native messaging application. It sends nothing to any remote server. The UI is in Spanish.

**DRM.** Offloader does not circumvent DRM. Widevine, PlayReady and FairPlay streams are detected (the `encrypted` media event and the markers in HLS/DASH manifests) and reported to the user; the download button is not offered for them.

**Native application.** Downloads are done by `com.offloader.host`, a Python script that runs `yt-dlp`. It is not bundled with the extension; users install it from `https://github.com/naelserin1/offloader` with `host/install.sh` (Linux, macOS) or `host\install.bat` (Windows). Its source is also included in the source package under `host/`. Without it the extension still detects videos, and the popup explains that the helper is missing.

**Data sent to the native application** (declared as `browsingActivity` and `websiteContent`): only when the user starts a download, the video URL, the page URL, the `Referer`, `Origin` and `User-Agent` headers, the cookies needed for that URL, a file name, and the user's choices for that download (quality cap, video or audio only, container, subtitle languages). Cookies for a URL on a different site than the page are limited to those marked `SameSite=None`. The helper deletes the cookies before reporting the download as finished. Nothing else leaves the browser.

**Permissions.**

- `webRequest` and `<all_urls>`: observe (never block or modify) requests to recognise HLS/DASH manifests and media files on whatever site the user is watching.
- Content script on all URLs: find `<video>` elements and known embedded players in every frame, and handle the Alt + double-click gesture on a video.
- `scripting`: inspect the tab's frames on demand (`scripting.executeScript` with a bundled function) when the popup opens, to explain why nothing was detected, and to read the page title used as the file name.
- `cookies`: read the cookies for the video being downloaded so that the helper can fetch content the user is logged in to.
- `nativeMessaging`: talk to the helper.
- `storage`: the user's settings (`storage.local`: the on/off switch and the download options set on the options page) and per-tab detection state (`storage.session`).

The only request the extension makes on its own is re-reading an HLS/DASH manifest it has already seen on the network (and, for a master playlist, its first variant) to list qualities and detect encryption. It does so without following redirects, with the user's session only for same-site URLs, and never towards private network addresses from a public page.

**How to test.** Open any page with an HTML5 video, an HLS stream or a DASH stream and click the toolbar button: the video is listed with its qualities. With the helper installed, "Descargar" saves it to the user's videos folder (`~/Videos/Offloader/` on Linux, `~/Movies/Offloader/` on macOS, `Videos\Offloader\` on Windows); the "Audio" key next to the qualities saves only the sound. Alt + double-click on the video starts the download directly. "Opciones" in the popup footer opens the options page (`options.html`, in a tab), where the defaults are set. The header switch turns the extension off: listeners are removed and the stored state is cleared.

**Changes in 0.2.0.** Audio-only downloads, an options page (default quality, container, audio format, subtitle languages, gesture on/off), and a helper that also runs on macOS and Windows. No new permissions. The only addition to what the helper receives is the user's own choices listed above.

**Build.** See `SOURCE_CODE_REVIEW.md` in the source package: `npm ci && npm run zip`. The bundle is not minified.

**Linter warning.** `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION` is expected: the extension is desktop-only (it depends on native messaging) and declares no `gecko_android` range.
