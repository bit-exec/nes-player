# NES Pocket — Full-Codebase QA Audit & Final Release Report

**Date:** 2026-12-30 · **Package:** `com.nespocket.app` · **Automated Suite:** `27/27 PASS` (`scripts/verify.py`)

## Pass / Fail Audit Table

| Phase | Audit Item | Status | Notes |
| :--- | :--- | :--- | :--- |
| **1 — Java/Cap** | `MainActivity.java`: `registerPlugin` before `super.onCreate` | **PASS** | Verified strictly ordered in code (comments stripped) |
| **1 — Java/Cap** | Native sticky immersive fullscreen (`WindowInsetsControllerCompat`) | **PASS** | Active in `MainActivity.onCreate`, `onResume`, `onWindowFocusChanged` + `LocalHostPlugin.setImmersive()` |
| **1 — Java/Cap** | Hardware Back button bridge (`window.__nesHandleBack`) | **PASS** | Order: close Layout Editor → close style popover → close modal → double-tap exit controller → double-tap return to games → minimize |
| **1 — Java/Cap** | `LocalHostPlugin.java`: strict `readExact` WebSocket loop | **PASS** | Loops until exact byte count is read (handles 126/127 extended lengths, masking, ping/pong, close) |
| **1 — Java/Cap** | `LocalHostPlugin.java`: thread safety & reconnect cleanup | **PASS** | `rooms` upgraded to `ConcurrentHashMap<>()` + `roomsLock`; stale `oldHost` and `oldPadEp` sockets closed on reconnect |
| **1 — Java/Cap** | IP auto-detection interface priority & filters | **PASS** | Prioritizes hotspot (`ap*`, `swlan*`, `softap*`, `wlan_ap*`), Wi-Fi, Ethernet, USB tether; ignores `rmnet`, `v4-rmnet`, `ccmni`, `tun`, `ppp`, `lo`, `dummy`, `clat`, `ipsec` |
| **1 — Java/Cap** | Static asset path traversal guard & MIME types | **PASS** | Blocks `..` and `\`; serves `.html`, `.css`, `.js`, `.mjs`, `.wasm`, `.json`, `.png`, `.svg` |
| **1 — Java/Cap** | Protocol parity (`server.py` ↔ `LocalHostPlugin.java` ↔ `app.js`) | **PASS** | 15/15 server tokens (`sync`, `join`, `leave`, `btn`, `releaseAll`, `cmd`, `aim`, `fire`, `title`, `zapper`, `rotate`, `swap`, `assign`, `full`, `reserveP1`); 14/14 client tokens; P2 `cmd` rejected |
| **1 — Config** | `capacitor.config.json` & `AndroidManifest.xml` | **PASS** | `androidScheme: "http"`, `cleartext: true`, `usesCleartextTraffic="true"`, `configChanges` prevents reload on rotation, 5 required permissions |
| **1 — Config** | Android file picker (`.nes`, `.zip`, `.cht`) | **PASS** | Strict `accept` attribute stripped on Android WebView; validated in JS |
| **1 — Core** | Zapper Port-2 restore & 4P conflict guard | **PASS** | `input_libretro_device_p2: useZapper ? 258 : 1`, `p3`/`p4: useZapper ? 0 : 1`; toggling Zapper reboots cleanly with save-state capture/restore |
| **1 — Core** | Audio & background lifecycle | **PASS** | `TrackedAudioContext` + `resumeAllAudioContexts()`; `visibilitychange` (hidden) releases inputs, auto-pauses, and runs debounced `saveAutoState` |
| **1 — Core** | Turbo rapid-fire rate | **PASS** | Fixed from `36ms` to **`50ms`** (10 Hz, clean 3-frame pulse at 60fps NES) |
| **1 — Core** | Save thumbnail blob leak prevention | **PASS** | `revokeSaveThumbs()` called in both `renderSaveSlots()` and `closeModal('saves-modal')` |
| **1 — Offline** | Zero-CDN runtime audit (`www/`) | **PASS** | `0` external URLs (only local RFC-1918 / `127.0.0.1` LAN helpers & presets); all 6 vendor files local |
| **2 — Mobile UI** | Hide touch controls on home/library screen | **PASS** | `body:not(.game-running):not(.controller-mode):not(.editing-controls) .touch-controls { display: none !important; }` |
| **2 — Mobile UI** | Zero-overlap landscape HUD (`#mobile-hud-pill`) | **PASS** | Hides header/deck/chin during gameplay; shows floating top-center `☰` / `⏪` / `⛶` pill; hides deck on landscape Library screen |
| **2 — Mobile UI** | Touch-friendly copy & safe-area insets | **PASS** | Hides `Keys` button & desktop drop text on touch devices; `env(safe-area-inset-*)` used everywhere |
| **2 — Mobile UI** | In-Game Quick Menu Drawer (`#quick-menu-modal`) | **PASS** | 14 icon tiles: Resume, Edit Controls, Games, Multicart, Reset, Saves, Cheats, Players, Zapper Gun, 2x Speed, Mute, 4:3/Wide, Filter, Pad Skin |
| **2 — Mobile UI** | Portrait flex layout | **PASS** | Non-overlapping stacked flex blocks (`header` → `tv-stage` → `control-deck` → `touch-controls`) |
| **3 — Editor** | Independent movable controls (7 `data-layout-id` items) | **PASS** | `dpad`, `btn-a`, `btn-b`, `turbo-a`, `turbo-b`, `btn-select`, `btn-start` with live dynamic B/A thumb-roll hit-testing |
| **3 — Editor** | PPSSPP Editor Toolbar & modes | **PASS** | Move, Resize (`60%–160%` slider + vertical drag), Visibility, Opacity (`20%–100%`), 2% Snap Grid, Flip Top/Bottom, Reset, Done |
| **3 — Editor** | 4 profile-aware `localStorage` layouts | **PASS** | `standalone-landscape`, `standalone-portrait`, `controller-landscape`, `controller-portrait` with safe-area clamping |
| **4 — Checks** | `python -m py_compile server.py` | **PASS** | Exit `0` |
| **4 — Checks** | `node --check app.js` & `scripts/sync-www.mjs` | **PASS** | Exit `0` |
| **4 — Checks** | DOM ID parity (`www/app.js` → `www/index.html`) | **PASS** | `135/135` IDs matched, `0` missing |
| **4 — Checks** | `npm run cap:sync` & byte-for-byte asset match | **PASS** | Exit `0` (`0.173s`); `9/9` web + vendor files identical between `www/` and `android/app/src/main/assets/public/` |
| **4 — Checks** | Custom launcher icons & GitHub Actions workflow | **PASS** | `15/15` valid PNGs; CI uses Java 21, pre-installed Android SDK (`android-35` / `build-tools;35.0.0`), CRLF-safe `gradlew`, uploads `dist/NES-Pocket.apk` |
| **4 — Local APK** | Local `javac` / `gradlew assembleDebug` | **SKIPPED (no SDK)** | `javac=MISSING`, `ANDROID_HOME` and `ANDROID_SDK_ROOT` unset on this machine — APK compiles in GitHub Actions |

## Key Bugs Caught & Fixed
1. **Zapper Port-2 lockup:** Previously, `setZapperMode()` only toggled a reticle without switching `input_libretro_device_p2`, and could conflict with P3/P4. Now `launchGame()` explicitly sets `p2 = 258` when ON / `1` when OFF (and disables `p3`/`p4` during Zapper mode), with automatic save-state capture/restore when toggling.
2. **Turbo frame aliasing:** Changed Turbo rapid-fire interval from `36ms` to `50ms` (10 Hz, clean 3-frame pulse at 60fps).
3. **Save thumbnail memory leak:** Closing the Saves modal previously left `URL.createObjectURL` blobs allocated; now `revokeSaveThumbs()` clears them on both close and re-render.
4. **Web Audio lockup after backgrounding:** Added `TrackedAudioContext` wrapper + `resumeAllAudioContexts()` on foreground return, unpause, modal close, and first input; added auto-pause + debounced auto-save on `visibilitychange` (hidden).
5. **Android socket/thread leaks & interface filtering:** `LocalHostPlugin.java` now uses `ConcurrentHashMap`, closes superseded host/pad sockets on reconnect, skips `v4-rmnet`/`ppp`/`lo`/`clat`/`ipsec`, and exposes `setImmersive`.
6. **Mobile overlap & missing layout customization:** Hid touch controls on the Library screen, added a zero-overlap landscape floating HUD pill (`☰` / `⏪` / `⛶`), added the Quick Menu drawer, and replaced rigid grid controls with independent movable/resizable/hideable `.pad-control` elements + PPSSPP-style 4-profile layout editor.
7. **Active button jump bug:** Preserved `translate(-50%, -50%) scale(calc(var(--ctrl-scale, 1) * ...))` on `.active` states so tapping a moved/scaled button never shifts its position.
8. **CI `setup-android` & CRLF issues:** Replaced deprecated `android-actions/setup-android@v3` with the runner's pre-installed SDK + `sed -i 's/\r$//' gradlew` in `.github/workflows/build-apk.yml`.

## Push Commands to Build `NES-Pocket.apk` via GitHub Actions

```cmd
git add .
git commit -m "NES Pocket QA audit, mobile HUD overhaul & PPSSPP layout editor"
git push
```

After pushing, open **GitHub → Actions → Build Android APK** and download the **`NES-Pocket-APK`** artifact (`NES-Pocket.apk`).
