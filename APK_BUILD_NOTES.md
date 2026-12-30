# NES Pocket — Final Release & Android APK Build Notes

**Package ID:** `com.nespocket.app` · **App Name:** `NES Pocket` · **Mode:** 100% Offline (Zero CDN)

## What's Included in This Release
- **Embedded Offline Multiplayer Server (`LocalHostPlugin.java`):** Zero-dependency Capacitor 7 plugin using standard Java/Android APIs (`ServerSocket`, `MessageDigest`, `Base64`, `NetworkInterface`). Serves the bundled web assets from `assets/public/` and runs the full RFC-6455 WebSocket server on port `8000` (auto-fallback `8001–8010`) with automatic hotspot/Wi-Fi IP detection (`ap*`/`swlan*`/`softap*`/`wlan*`).
- **Host Plays as P1 (`reserveP1`):** Enabled by default when hosting on Android (OFF by default on desktop `server.py`). Host uses touch or Bluetooth Gamepad 1 while joining phones auto-assign to `P2 → P3 → P4`.
- **Android APK Polish & Reliability:**
  - `capacitor.config.json`: `androidScheme: "http"` and `cleartext: true` (prevents HTTPS→WS mixed-content blocks on local hotspot URLs while keeping `http://localhost` a secure context for IndexedDB, WASM, WakeLock, and Gamepad API).
  - `AndroidManifest.xml`: `usesCleartextTraffic="true"`, `configChanges` preserving active games across rotation, and permissions `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `WAKE_LOCK`, `VIBRATE`.
  - **File Picker Fix:** Strict `accept` attribute is removed on Android WebView so `.nes`, `.zip`, and `.cht` files are never greyed out, with extension validation in JS.
  - **Hardware Back Button:** Double-tap within 2 seconds during gameplay ("Press back again to return to games"); closes open modals or exits Controller Mode cleanly.
  - **Auto-Save & Resume:** Auto-saves to `${romId}:autosave` on `visibilitychange`, `pagehide`, and before ejecting; surfaces a `▶ Resume` chip and autosave bar when available.
  - **Join Pad UX:** Remembers last host IP/URL in `localStorage`, provides 1-tap hotspot presets (`http://192.168.43.1:8000`, `http://192.168.137.1:8000`), and shows friendly hotspot troubleshooting messages.
  - **Custom Launcher Icon:** Retro charcoal/red/white NES Pocket PNG icons generated across all 5 mipmap densities (`mdpi`–`xxxhdpi`, 15 PNGs total).
- **All Existing Features Preserved:** Laptop `python server.py` host mode, 4-Player Party Mode (P1–P4), Duck Hunt / Zapper Mode (mouse, touch, wireless Aim Pad), Hold-to-Rewind, FCEUmm quality boosts (`nospritelimit`, `overscan_h`, high audio) + `GB Green` filter, Quick Cheats + custom/`.cht` import, Controller Skins + Button Size slider (`80%–125%`), Multicart Menu power-cycle button, Fullscreen + `4:3`/`Wide` toggle, 3 visual save slots, and Bluetooth/USB 2P gamepads.

## QA Summary Table

| Check | Status | Details |
| :--- | :--- | :--- |
| `npm run cap:sync` | **PASS** | Web assets & vendor bundle synced cleanly to `www/` and `android/app/src/main/assets/public/` |
| `python -m py_compile server.py` | **PASS** | Zero syntax errors |
| `node --check app.js` / `scripts/sync-www.mjs` | **PASS** | Zero syntax errors |
| Zero-CDN Audit (`www/index.html`, `style.css`, `app.js`) | **PASS** | 0 external `http://` / `https://` runtime URLs |
| Offline Vendor Bundle (`www/vendor/` & Android assets) | **PASS** | All 6 files present & non-empty (`nostalgist.esm.js`, `fceumm_libretro.js`, `fceumm_libretro.wasm`, `peerjs.min.js`, `qrcode.esm.js`, `dijkstrajs.esm.js`) |
| `qrcode.esm.js` Local Import | **PASS** | Uses local `./dijkstrajs.esm.js` (no `/npm/` CDN import) |
| DOM ID Parity (`www/app.js` → `www/index.html`) | **PASS** | 99/99 IDs matched, 0 missing |
| `server.py` WebSocket Protocol (`scripts/verify.py`) | **PASS** | 9/9 checks passed via in-memory mock sockets (4P P1–P4, `full`, `title`/`zapper`, `btn`/`rewind`/`releaseAll`/`aim`/`fire`, `rotate`, disconnect auto-release, `reserveP1` static & dynamic) |
| Java Balance & Protocol Parity (`scripts/verify.py`) | **PASS** | `LocalHostPlugin.java` & `MainActivity.java` balanced (single-pass lexer); 15/15 server tokens in `server.py` & `LocalHostPlugin.java`, 14/14 client tokens in `app.js` (servers also accept legacy `swap`) |
| Capacitor Config & `AndroidManifest.xml` | **PASS** | `androidScheme: "http"`, `cleartext: true`, `usesCleartextTraffic="true"`, `configChanges`, 5 permissions |
| Custom Launcher Icons | **PASS** | 15/15 valid PNGs across `mdpi`, `hdpi`, `xhdpi`, `xxhdpi`, `xxxhdpi` |
| GitHub Actions & Gradle Config | **PASS** | Java 21 (Temurin), Gradle `8.11.1`, `compileSdkVersion 35`, uploads `dist/NES-Pocket.apk` |
| **Local APK Compile (`gradlew assembleDebug`)** | **CAVEAT** | Java JDK and Android SDK are not installed locally (`java`/`javac` absent, `ANDROID_HOME` unset), so `LocalHostPlugin.java` & APK compilation must run via GitHub Actions (or after installing Android Studio/JDK 21). |
| **Loopback TCP Socket Probe** | **CAVEAT** | Loopback connections (`127.0.0.1`) were blocked in the sandbox environment; WebSocket protocol was verified via in-memory mock sockets in `scripts/verify.py` (23/23 passed). |

## Get `NES-Pocket.apk` via GitHub Actions (3 Steps)

1. **Push this folder to GitHub:**
   ```powershell
   git init
   git add .
   git commit -m "NES Pocket final release"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. **Open the workflow run:** On GitHub, go to **Actions → Build Android APK** and wait ~3 minutes for the build (Java 21 + Gradle 8.11.1 + Android SDK 35) to finish.
3. **Download & install:** Download the **`NES-Pocket-APK`** artifact, extract `NES-Pocket.apk`, transfer to your Android phone(s), and install it (allow "Install unknown apps" if prompted).

*(Optional local build if you install JDK 21 + Android Studio later: `npm run cap:sync`, then `cd android && .\gradlew.bat assembleDebug` → output at `android\app\build\outputs\apk\debug\app-debug.apk`.)*

## Offline 2-Player (up to 4-Player) on Android — Hotspot Mode (3 Steps)

No internet and no laptop required:

1. **Host phone starts Hotspot & Room:** Turn on **Mobile Hotspot** (no mobile data needed), open **NES Pocket**, load a `.nes` game, and tap **Players**. Keep **Host Plays as P1** turned **ON** (or turn **OFF** if using Phone 1 as a mini TV).
2. **Join Phone 2 (and P3 / P4):** Connect the other phone(s) to Phone 1's hotspot Wi-Fi. Then either:
   - Scan the **QR code** shown on Phone 1 using Chrome (works without even installing the APK on Phone 2!), **or**
   - Open the **NES Pocket APK → Join Pad**, tap the hotspot IP preset (e.g. `http://192.168.43.1:8000` or the exact IP shown on Phone 1), enter the **4-letter Room Code**, and tap **Connect**.
3. **Play offline:** Phone 2 lights up as **P2 (Blue)** (next phones get **P3 Green** and **P4 Gold**). Tap **Rotate Players** anytime to swap seats without reconnecting.

## Laptop Host Mode (Optional)
Run `python server.py` inside this folder and open the printed `http://<laptop-ip>:8000` URL on your laptop and phones.
