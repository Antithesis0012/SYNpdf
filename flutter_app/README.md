# SYNpdf: Flutter app

The client for SYNpdf: log in, upload PDFs, read them, and continue on any
device from the page where you stopped. **The primary, verified target is
Flutter Web (Chrome).** The code is cross-platform; see [Other platforms](#other-platforms).

## Run it (Web)

The backend must be running first (`docker compose up -d --wait` in the repo root).

```bash
cd flutter_app
flutter pub get

# development (hot reload)
flutter run -d chrome

# release build, served locally
flutter build web --release --no-web-resources-cdn
python3 -m http.server 5050 --directory build/web     # open http://localhost:5050
```

`--no-web-resources-cdn` bundles Flutter's rendering engine (CanvasKit) with
the app. Without it, the first load fetches it from Google's CDN, which took
about 13 s here. With it, a fresh browser opens the app in about 4 s. The only
outside request left is the Roboto font from Google Fonts.

**Server address.** The app talks to the gateway at `http://localhost:8080`
by default. To change it:
- in the app: **Server: …** link on the login screen, or **Settings → Server** (saved on the device; **Test** checks `/health/live`)
- at build time: `flutter run -d chrome --dart-define=API_BASE_URL=http://192.168.1.20:8080`

The gateway already sends the CORS headers Flutter Web needs (`CORS_ORIGINS=*` by default).

## Features
| Screen | What it does |
|---|---|
| Login / Register | Client-side validation matching the server's rules; server errors shown inline; spinner while busy |
| My PDFs | Thumbnail, name, status badge (Processing / Ready / Failed), size, page count, reading progress bar. Pull to refresh; **polls every 3 s while any PDF is processing**; refreshes when the app returns to the foreground; delete with confirmation |
| Upload | Picks a PDF (≤ 50 MB, checked before sending), **streams** it with a progress bar, cancel, retry |
| Viewer | Downloads with progress, then opens **at the saved page**, fetching the latest position in case another device moved it. Saves the page **1.2 s after you stop turning pages** and again when you leave |
| Settings | Account, **appearance (System / Light / Dark)**, server address, log out |

Every screen handles **loading, error (with "Try again"), empty and data**.

**Dark mode.** The app follows the device's light or dark setting by
default. Users can override it in **Settings → Appearance**, or with the
icon at the top right of the login and register screens. The choice is saved
on the device and applied from the first frame (no flash of the wrong theme).
Both themes are generated from one seed color, so every screen gets correct
contrast without per-screen dark-mode code. The viewer's background follows
the theme; PDF pages keep their own colors.

### Error handling (dio interceptor, [api_client.dart](lib/src/core/api_client.dart))
| Response | What the user sees |
|---|---|
| 401 on an authenticated request | Token cleared, back to the login screen, "Your session has expired" |
| 429 | Snackbar "Whoa, slow down a little! Please try again in N seconds." (from `Retry-After`) |
| 503 | Snackbar "Service temporarily unavailable" (circuit breaker open) |
| No connection | "Can't reach the server. Check your connection and the server address in Settings." |
| Any error | The server's message, plus its `requestId` so it can be found in the logs |

The token is never sent to `/auth/*`. A 401 from a wrong password therefore
never counts as an expired session.

## Code map
```
lib/
  main.dart                     loads the saved server address, starts Riverpod
  src/app.dart                  MaterialApp, light/dark theme, AuthGate (login vs library)
  src/config/api_config.dart    default base URL (Android emulator: 10.0.2.2), validation
  src/core/
    api_client.dart             dio + interceptor (auth header, 401/429/503)
    api_exception.dart          one error type built from {error:{code,message,requestId}}
    secure_store.dart           flutter_secure_storage wrapper (+ in-memory version for tests)
    messenger.dart              app-wide snackbars, throttled
  src/models/                   User/Session (reads JWT exp), PdfDocument
  src/data/                     AuthRepository, PdfRepository (interfaces + HTTP implementations)
  src/state/providers.dart      Riverpod: session, server URL, dio, PDF list (polling), thumbnails, upload
  src/ui/screens/               login, register, pdf_list, upload, viewer, settings
  src/ui/widgets/               state views, status badge, thumbnail, server settings
```
Packages: `dio`, `flutter_riverpod` (the only state solution), `flutter_secure_storage`,
`pdfrx` (viewer), `file_picker`.

`pdfrx` is at 2.2.24, the newest version this Flutter SDK (3.38.8) can resolve.
3.x needs a newer Flutter. The same applies to Riverpod (3.3.2 vs 3.5).

## Quality
```bash
flutter analyze                       # 0 issues
flutter test --exclude-tags live      # 29 tests: widget tests for login + list, HTTP error paths, interceptor, theme
flutter test test/live                # 8 tests against the running backend (skipped if it isn't up)
```
| Test file | Covers |
|---|---|
| `login_screen_test.dart` | form validation, spinner, success → library and session saved, server error + retry, network error, register link, expired saved session |
| `pdf_list_screen_test.dart` | loading, empty, data (badges, page info, thumbnails), error + retry, polling while processing, pull-to-refresh, delete |
| `http_errors_ui_test.dart` | real dio + interceptor → screen: 429 snackbar with seconds, 503 + recovery, 401 → login, offline |
| `api_client_test.dart` | bearer header, 401 / 429 / 503 hooks, no token on `/auth/*` |
| `theme_mode_test.dart` | follows the system by default; choosing Dark on login applies and saves it; a saved choice applies on start; Settings switches it |
| `live/backend_contract_test.dart` | register, login, streamed upload with progress, worker → ready, thumbnail, byte-identical download, progress sync, 401, 429 |

Also checked by hand: the release Web build driven in headless Chrome through
login (wrong password, then right), upload via the file picker, the list
turning Ready with a thumbnail, the viewer, resuming at a page set by another
"device", and the error screen and recovery while pdf-service was stopped.

## Other platforms
Configured but **not built or tested** (the focus is Web):
- **Android:** INTERNET permission and cleartext HTTP to the dev gateway are enabled; the emulator default is `http://10.0.2.2:8080`. Needs `flutter doctor --android-licenses` first.
- **iOS / macOS:** App Transport Security allows the HTTP dev server; macOS has network and file-picker entitlements. Needs a Mac.
- **Linux desktop:** needs `libsecret-devel` (Fedora) or `libsecret-1-dev` (Debian/Ubuntu) for secure storage.
- **Windows:** pdfrx needs Developer Mode enabled to build.

For production, serve the API over HTTPS and remove the cleartext/ATS exceptions.
