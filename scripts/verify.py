import io
import json
import os
import re
import struct
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import server  # noqa: E402

FAILURES = []
CHECKS = []


def record(name, ok, detail=""):
    CHECKS.append((name, ok, detail))
    status = "PASS" if ok else "FAIL"
    suffix = f" — {detail}" if detail else ""
    print(f"[{status}] {name}{suffix}")
    if not ok:
        FAILURES.append((name, detail))


# ---------------------------------------------------------------------------
# In-memory WebSocket transport to test server.py protocol without TCP sockets
# ---------------------------------------------------------------------------
def encode_client_frame(payload_obj, opcode=0x1, mask_bytes=b"\x12\x34\x56\x78"):
    raw = json.dumps(payload_obj).encode("utf-8") if isinstance(payload_obj, dict) else payload_obj
    n = len(raw)
    header = bytearray([0x80 | opcode])
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack(">H", n))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack(">Q", n))
    header.extend(mask_bytes)
    masked = bytes(raw[i] ^ mask_bytes[i & 3] for i in range(n))
    return bytes(header) + masked


def decode_server_frames(raw_bytes):
    msgs = []
    pos = 0
    while pos + 2 <= len(raw_bytes):
        b1, b2 = raw_bytes[pos], raw_bytes[pos + 1]
        pos += 2
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack(">H", raw_bytes[pos:pos + 2])[0]
            pos += 2
        elif length == 127:
            length = struct.unpack(">Q", raw_bytes[pos:pos + 8])[0]
            pos += 8
        payload = raw_bytes[pos:pos + length]
        pos += length
        if (b1 & 0x0F) == 0x1:
            msgs.append(json.loads(payload.decode("utf-8")))
    return msgs


class MockSocket:
    def __init__(self):
        self.sent = bytearray()
        self.lock = threading.Lock()

    def sendall(self, data):
        with self.lock:
            self.sent.extend(data)

    def drain_messages(self):
        with self.lock:
            raw = bytes(self.sent)
            self.sent.clear()
        return decode_server_frames(raw)


class FeedStream:
    """Thread-safe blocking stream fed with client WS frames."""
    def __init__(self):
        self.buf = bytearray()
        self.closed = False
        self.cond = threading.Condition()

    def push_msg(self, obj):
        with self.cond:
            self.buf.extend(encode_client_frame(obj))
            self.cond.notify_all()

    def close(self):
        with self.cond:
            self.closed = True
            self.cond.notify_all()

    def read(self, n):
        with self.cond:
            while len(self.buf) < n and not self.closed:
                self.cond.wait(timeout=1.0)
            if len(self.buf) < n:
                return b""
            out = bytes(self.buf[:n])
            del self.buf[:n]
            return out


def make_handler(feed, sock):
    h = server.NesHandler.__new__(server.NesHandler)
    h.rfile = feed
    h.connection = sock
    return h


def wait_for_msgs(sock, count, timeout=1.5):
    deadline = time.time() + timeout
    collected = []
    while len(collected) < count and time.time() < deadline:
        collected.extend(sock.drain_messages())
        if len(collected) < count:
            time.sleep(0.01)
    return collected


def test_server_protocol():
    server.ROOMS.clear()
    room_code = "TEST"

    # 1) Start host with reserveP1=False
    host_feed, host_sock = FeedStream(), MockSocket()
    host_h = make_handler(host_feed, host_sock)
    t_host = threading.Thread(target=host_h.run_host_ws, args=(room_code, {"sock": host_sock, "lock": threading.Lock()}, False), daemon=True)
    t_host.start()
    sync_msgs = wait_for_msgs(host_sock, 1)
    record("server.py host sync", len(sync_msgs) == 1 and sync_msgs[0] == {"t": "sync", "players": [], "reserveP1": False}, str(sync_msgs))

    # 2) Connect 4 pads -> P1..P4
    pads = []
    for i in range(4):
        pf, ps = FeedStream(), MockSocket()
        ph = make_handler(pf, ps)
        t = threading.Thread(target=ph.run_pad_ws, args=(room_code, f"c{i}", {"sock": ps, "lock": threading.Lock()}), daemon=True)
        t.start()
        am = wait_for_msgs(ps, 1)
        hm = wait_for_msgs(host_sock, 1)
        pads.append((pf, ps, t, am[0] if am else None))
        assert hm and hm[0] == {"t": "join", "p": i + 1}, f"Expected join P{i+1}, got {hm}"
    assigned_slots = [p[3]["player"] for p in pads]
    record("server.py 4-player assignment (P1-P4)", assigned_slots == [1, 2, 3, 4], str(assigned_slots))

    # 3) 5th pad receives {"t": "full"}
    p5f, p5s = FeedStream(), MockSocket()
    make_handler(p5f, p5s).run_pad_ws(room_code, "c5", {"sock": p5s, "lock": threading.Lock()})
    full_msgs = p5s.drain_messages()
    record("server.py 5th player rejected as full", full_msgs == [{"t": "full"}], str(full_msgs))

    # 4) Broadcast title & zapper
    host_feed.push_msg({"t": "title", "title": "Duck Hunt"})
    host_feed.push_msg({"t": "zapper", "v": True})
    p0_updates = wait_for_msgs(pads[0][1], 2)
    record("server.py title + zapper broadcast",
           {"t": "game", "title": "Duck Hunt"} in p0_updates and {"t": "zapper", "v": True} in p0_updates,
           str(p0_updates))

    # 5) Button press, releaseAll, rewind hold/release, aim & fire
    pads[0][0].push_msg({"t": "btn", "b": "a", "d": 1})
    pads[0][0].push_msg({"t": "cmd", "c": "rewind", "d": 1})
    pads[0][0].push_msg({"t": "releaseAll"})
    pads[1][0].push_msg({"t": "aim", "x": 0.25, "y": 0.75})
    pads[1][0].push_msg({"t": "fire", "x": 0.25, "y": 0.75, "d": 1, "offscreen": False})
    pads[1][0].push_msg({"t": "fire", "x": 0.0, "y": 0.0, "d": 0, "offscreen": True})
    hm = wait_for_msgs(host_sock, 7)
    record("server.py btn/rewind/releaseAll/aim/fire",
           {"t": "btn", "p": 1, "b": "a", "d": 1} in hm
           and {"t": "cmd", "c": "rewind", "d": 1} in hm
           and {"t": "btn", "p": 1, "b": "a", "d": 0} in hm
           and {"t": "cmd", "c": "rewind", "d": 0} in hm
           and {"t": "aim", "p": 2, "x": 0.25, "y": 0.75} in hm
           and {"t": "fire", "p": 2, "x": 0.25, "y": 0.75, "d": 1, "offscreen": False} in hm
           and {"t": "fire", "p": 2, "x": 0.0, "y": 0.0, "d": 0, "offscreen": True} in hm,
           str(hm))

    # 6) Rotate players
    host_feed.push_msg({"t": "rotate"})
    rot_sync = wait_for_msgs(host_sock, 1)
    rotated_slots = []
    for pf, ps, t, _ in pads:
        msgs = wait_for_msgs(ps, 1)
        rotated_slots.append(msgs[-1].get("player") if msgs else None)
    record("server.py rotate players",
           rot_sync and rot_sync[0]["t"] == "sync" and rot_sync[0]["players"] == [1, 2, 3, 4]
           and rotated_slots == [2, 3, 4, 1],
           f"sync={rot_sync}, slots={rotated_slots}")

    # 6b) Confirm cmd is strictly P1-only (pad holding P2 sends cmd -> ignored)
    p2_idx = rotated_slots.index(2)
    pads[p2_idx][0].push_msg({"t": "cmd", "c": "pause"})
    time.sleep(0.08)
    p2_cmd_leaked = host_sock.drain_messages()
    record("server.py ignores cmd from non-P1 player",
           not any(m.get("t") == "cmd" for m in p2_cmd_leaked),
           str(p2_cmd_leaked) if p2_cmd_leaked else "strictly P1-only")

    # 7) Rewind auto-release on disconnect + leave notification (using pad that now holds P1)
    p1_idx = rotated_slots.index(1)
    p1_feed, p1_sock, p1_thread, _ = pads[p1_idx]
    p1_feed.push_msg({"t": "cmd", "c": "rewind", "d": 1})
    p1_feed.push_msg({"t": "btn", "b": "b", "d": 1})
    wait_for_msgs(host_sock, 2)
    p1_feed.close()
    p1_thread.join(timeout=1.5)
    disc_msgs = wait_for_msgs(host_sock, 3)
    record("server.py disconnect releases held btn + rewind",
           {"t": "btn", "p": 1, "b": "b", "d": 0} in disc_msgs
           and {"t": "cmd", "c": "rewind", "d": 0} in disc_msgs
           and {"t": "leave", "p": 1} in disc_msgs,
           str(disc_msgs))

    # Clean up remaining pads & host
    for idx, (pf, _, t, _) in enumerate(pads):
        if idx != p1_idx:
            pf.close()
            t.join(timeout=1.5)
    host_feed.close()
    t_host.join(timeout=1.5)

    # 8) reserveP1=True test: first joining phone gets P2, next gets P3, P4, then full; dynamic toggle moves P1 -> free slot
    r2 = "RESV"
    h2f, h2s = FeedStream(), MockSocket()
    th2 = threading.Thread(target=make_handler(h2f, h2s).run_host_ws, args=(r2, {"sock": h2s, "lock": threading.Lock()}, True), daemon=True)
    th2.start()
    wait_for_msgs(h2s, 1)
    pf2, ps2 = FeedStream(), MockSocket()
    tp2 = threading.Thread(target=make_handler(pf2, ps2).run_pad_ws, args=(r2, "r-p2", {"sock": ps2, "lock": threading.Lock()}), daemon=True)
    tp2.start()
    am2 = wait_for_msgs(ps2, 1)
    record("server.py reserveP1=True assigns first phone to P2",
           am2 and am2[0].get("player") == 2, str(am2))
    pf2.close(); tp2.join(timeout=1.5)
    h2f.close(); th2.join(timeout=1.5)

    # Dynamic reserveP1 toggle when a pad currently occupies P1
    r3 = "DYNR"
    h3f, h3s = FeedStream(), MockSocket()
    th3 = threading.Thread(target=make_handler(h3f, h3s).run_host_ws, args=(r3, {"sock": h3s, "lock": threading.Lock()}, False), daemon=True)
    th3.start()
    wait_for_msgs(h3s, 1)
    pf3, ps3 = FeedStream(), MockSocket()
    tp3 = threading.Thread(target=make_handler(pf3, ps3).run_pad_ws, args=(r3, "dyn-1", {"sock": ps3, "lock": threading.Lock()}), daemon=True)
    tp3.start()
    wait_for_msgs(ps3, 1)
    wait_for_msgs(h3s, 1)
    h3f.push_msg({"t": "reserveP1", "v": True})
    ps3_reassign = wait_for_msgs(ps3, 1)
    hs3_sync = wait_for_msgs(h3s, 1)
    record("server.py dynamic reserveP1 bumps P1 to P2",
           ps3_reassign and ps3_reassign[0].get("player") == 2 and hs3_sync and hs3_sync[0].get("players") == [2],
           f"pad={ps3_reassign}, host={hs3_sync}")
    pf3.close(); tp3.join(timeout=1.5)
    h3f.close(); th3.join(timeout=1.5)


def check_balanced(text, filename):
    # Single-pass lexer so '//' inside strings like "http://" is never treated as a comment
    i = 0
    n = len(text)
    line = 1
    brace_stack = []
    paren_stack = []
    bracket_stack = []
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "\n":
            line += 1
            i += 1
            continue
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                if text[i] == "\n":
                    line += 1
                i += 1
            i += 2
            continue
        if ch in ('"', "'"):
            quote = ch
            start_line = line
            i += 1
            while i < n and text[i] != quote:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == "\n":
                    return False, f"Unclosed {quote} literal on line {start_line} in {filename}"
                i += 1
            if i >= n:
                return False, f"Unclosed {quote} literal on line {start_line} in {filename}"
            i += 1
            continue
        if ch == "{":
            brace_stack.append(line)
        elif ch == "}":
            if not brace_stack:
                return False, f"Unmatched '}}' on line {line} in {filename}"
            brace_stack.pop()
        elif ch == "(":
            paren_stack.append(line)
        elif ch == ")":
            if not paren_stack:
                return False, f"Unmatched ')' on line {line} in {filename}"
            paren_stack.pop()
        elif ch == "[":
            bracket_stack.append(line)
        elif ch == "]":
            if not bracket_stack:
                return False, f"Unmatched ']' on line {line} in {filename}"
            bracket_stack.pop()
        i += 1
    if brace_stack:
        return False, f"Unclosed '{{' from line {brace_stack[-1]} in {filename}"
    if paren_stack:
        return False, f"Unclosed '(' from line {paren_stack[-1]} in {filename}"
    if bracket_stack:
        return False, f"Unclosed '[' from line {bracket_stack[-1]} in {filename}"
    return True, "balanced"


def test_java_and_protocol_parity():
    plugin_path = os.path.join(ROOT, "android", "app", "src", "main", "java", "com", "nespocket", "app", "LocalHostPlugin.java")
    main_path = os.path.join(ROOT, "android", "app", "src", "main", "java", "com", "nespocket", "app", "MainActivity.java")
    py_text = open(os.path.join(ROOT, "server.py"), encoding="utf-8").read()
    java_text = open(plugin_path, encoding="utf-8").read()
    main_text = open(main_path, encoding="utf-8").read()
    js_text = open(os.path.join(ROOT, "app.js"), encoding="utf-8").read()

    ok_p, msg_p = check_balanced(java_text, "LocalHostPlugin.java")
    ok_m, msg_m = check_balanced(main_text, "MainActivity.java")
    record("LocalHostPlugin.java syntax balance", ok_p and '@CapacitorPlugin(name = "LocalHost")' in java_text, msg_p)
    main_code = re.sub(r"//.*", "", main_text)
    reg_idx = main_code.find("registerPlugin(LocalHostPlugin.class);")
    super_idx = main_code.find("super.onCreate(savedInstanceState);")
    record("MainActivity.java registerPlugin before super.onCreate & back/immersive",
           ok_m and 0 <= reg_idx < super_idx and "OnBackPressedCallback" in main_code
           and "__nesHandleBack" in main_code and "onResume" in main_code,
           msg_m)

    # Hardening assertions for LocalHostPlugin.java
    ignore_tokens = ["rmnet", "v4-rmnet", "ccmni", "tun", "ppp", "lo", "dummy"]
    missing_ignores = [tok for tok in ignore_tokens if f'"{tok}"' not in java_text]
    mime_tokens = [".html", ".css", ".js", ".mjs", ".wasm", ".json", ".png", ".svg"]
    missing_mimes = [tok for tok in mime_tokens if f'"{tok}"' not in java_text]
    record("LocalHostPlugin.java thread safety, immersive, readExact & filters",
           "ConcurrentHashMap" in java_text
           and "public void setImmersive" in java_text
           and "readExact(" in java_text
           and "closeEndpointQuietly(oldHost)" in java_text
           and "closeEndpointQuietly(oldPadEp)" in java_text
           and 'decoded.contains("..")' in java_text
           and not missing_ignores
           and not missing_mimes,
           f"ignores_missing={missing_ignores}, mimes_missing={missing_mimes}")

    # Phase 1-3 app.js audit assertions
    turbo_ok = "}, 50);" in js_text and "}, 36);" not in js_text
    zapper_ok = "input_libretro_device_p2: useZapper ? 258 : 1" in js_text and "input_libretro_device_p3: useZapper ? 0 : 1" in js_text
    leak_ok = "function revokeSaveThumbs()" in js_text and "if (id === 'saves-modal') revokeSaveThumbs();" in js_text
    audio_ok = "class TrackedAudioContext" in js_text and "resumeAllAudioContexts" in js_text
    profiles = ["standalone-landscape", "standalone-portrait", "controller-landscape", "controller-portrait"]
    profiles_ok = all(f"'{p}'" in js_text for p in profiles)
    back_idx = js_text.find("window.__nesHandleBack = function")
    back_body = js_text[back_idx:back_idx + 400] if back_idx >= 0 else ""
    back_ok = "if (isEditingControls)" in back_body and back_body.find("if (isEditingControls)") < back_body.find("MODAL_IDS")
    record("app.js Phase 1-3 fixes (Zapper/Turbo/Audio/Thumbs/Layout Editor)",
           turbo_ok and zapper_ok and leak_ok and audio_ok and profiles_ok and back_ok
           and "game-running" in js_text,
           f"turbo={turbo_ok} zapper={zapper_ok} leak={leak_ok} audio={audio_ok} profiles={profiles_ok} back={back_ok}")

    required_server_types = ["sync", "join", "leave", "btn", "releaseAll", "cmd", "aim", "fire", "title", "zapper", "rotate", "swap", "assign", "full", "reserveP1"]
    required_client_types = [t for t in required_server_types if t != "swap"]  # client sends 'rotate'; servers accept 'rotate' & legacy 'swap'
    missing_py = [t for t in required_server_types if f'"{t}"' not in py_text]
    missing_java = [t for t in required_server_types if f'"{t}"' not in java_text]
    missing_js = [t for t in required_client_types if (f"'{t}'" not in js_text and f'"{t}"' not in js_text and f"{t}:" not in js_text)]
    record("Protocol parity (server.py)", not missing_py, f"missing={missing_py}" if missing_py else "all 15 tokens present")
    record("Protocol parity (LocalHostPlugin.java)", not missing_java, f"missing={missing_java}" if missing_java else "all 15 tokens present")
    record("Protocol parity (app.js)", not missing_js, f"missing={missing_js}" if missing_js else "all 14 client tokens present (servers also accept legacy 'swap')")


def test_zero_cdn_and_dom_ids():
    forbidden = ("cdn.jsdelivr.net", "unpkg.com", "fonts.googleapis.com", "cdnjs.cloudflare.com", "esm.sh", "fonts.gstatic.com")
    lan_re = re.compile(r"^http://(127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:(\d+|\$\{androidHostInfo\.port\}))?(/.*)?$")
    allowed_dynamic = {"http://${val}", "http://${serverInput}"}
    hits = []
    for fname in ("index.html", "style.css", "app.js"):
        txt = open(os.path.join(ROOT, "www", fname), encoding="utf-8").read()
        for pat in forbidden:
            if pat in txt:
                hits.append(f"{fname}: {pat}")
        # Catch any https:// URLs or non-LAN http:// URLs
        for m in re.findall(r"https?://[^\s'\"`)]+", txt):
            if m in allowed_dynamic:
                continue
            if m.startswith("https://") or not lan_re.match(m):
                hits.append(f"{fname}: {m}")
    record("Zero-CDN audit on www/{index.html,style.css,app.js}", not hits, str(hits) if hits else "0 external URLs")

    html = open(os.path.join(ROOT, "www", "index.html"), encoding="utf-8").read()
    js = open(os.path.join(ROOT, "www", "app.js"), encoding="utf-8").read()
    ids = sorted(set(re.findall(r"\$\('([^']+)'\)", js)))
    # Filter dynamic template literal IDs (none expected in single-quote matches)
    missing = [i for i in ids if f'id="{i}"' not in html]
    record("DOM ID parity (www/app.js -> www/index.html)", not missing, f"checked {len(ids)} IDs; missing={missing}")


def test_vendor_assets():
    vendor_files = [
        "nostalgist.esm.js",
        "fceumm_libretro.js",
        "fceumm_libretro.wasm",
        "peerjs.min.js",
        "qrcode.esm.js",
        "dijkstrajs.esm.js",
    ]
    roots = [
        ("www/vendor", os.path.join(ROOT, "www", "vendor")),
        ("android/.../public/vendor", os.path.join(ROOT, "android", "app", "src", "main", "assets", "public", "vendor")),
    ]
    for label, d in roots:
        bad = []
        for f in vendor_files:
            p = os.path.join(d, f)
            if not os.path.isfile(p) or os.path.getsize(p) == 0:
                bad.append(f)
        record(f"Offline vendor bundle ({label})", not bad, f"missing/empty={bad}" if bad else "all 6 files non-empty")

    qr_code = open(os.path.join(ROOT, "www", "vendor", "qrcode.esm.js"), encoding="utf-8").read()
    qr_code_stripped = re.sub(r"/\*[\s\S]*?\*/", "", qr_code)
    record("qrcode.esm.js uses local dijkstrajs import", "./dijkstrajs.esm.js" in qr_code and "/npm/" not in qr_code_stripped)

    # Exact byte-for-byte sync check between www/ and android/app/src/main/assets/public/
    rel_files = ["index.html", "style.css", "app.js"] + [f"vendor/{f}" for f in vendor_files]
    mismatches = []
    www_root = os.path.join(ROOT, "www")
    and_root = os.path.join(ROOT, "android", "app", "src", "main", "assets", "public")
    for rel in rel_files:
        p1 = os.path.join(www_root, rel)
        p2 = os.path.join(and_root, rel)
        if not os.path.isfile(p1) or not os.path.isfile(p2):
            mismatches.append(f"{rel}:missing")
        elif open(p1, "rb").read() != open(p2, "rb").read():
            mismatches.append(f"{rel}:diff")
    record("Exact asset match (www/ == android/.../public/)", not mismatches, str(mismatches) if mismatches else f"{len(rel_files)}/{len(rel_files)} identical")


def test_android_config_icons_and_ci():
    cap = json.load(open(os.path.join(ROOT, "capacitor.config.json"), encoding="utf-8"))
    record("capacitor.config.json androidScheme=http & cleartext=true",
           cap.get("server", {}).get("androidScheme") == "http" and cap.get("server", {}).get("cleartext") is True and cap.get("appId") == "com.nespocket.app",
           str(cap.get("server")))

    manifest = open(os.path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml"), encoding="utf-8").read()
    perms = [
        "android.permission.INTERNET",
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.ACCESS_WIFI_STATE",
        "android.permission.WAKE_LOCK",
        "android.permission.VIBRATE",
    ]
    missing_perms = [p for p in perms if p not in manifest]
    record("AndroidManifest.xml cleartext + configChanges + 5 perms",
           'android:usesCleartextTraffic="true"' in manifest and "orientation|keyboardHidden|keyboard|screenSize" in manifest and not missing_perms,
           f"missing={missing_perms}" if missing_perms else "OK")

    densities = {
        "mipmap-mdpi": (48, 108),
        "mipmap-hdpi": (72, 162),
        "mipmap-xhdpi": (96, 216),
        "mipmap-xxhdpi": (144, 324),
        "mipmap-xxxhdpi": (192, 432),
    }
    bad_icons = []
    for folder, (lsz, fsz) in densities.items():
        for name, expect in (("ic_launcher.png", lsz), ("ic_launcher_round.png", lsz), ("ic_launcher_foreground.png", fsz)):
            p = os.path.join(ROOT, "android", "app", "src", "main", "res", folder, name)
            if not os.path.isfile(p):
                bad_icons.append(f"{folder}/{name}:missing")
                continue
            raw = open(p, "rb").read(24)
            if raw[:8] != b"\x89PNG\r\n\x1a\n":
                bad_icons.append(f"{folder}/{name}:bad-sig")
                continue
            w, h = struct.unpack(">II", raw[16:24])
            if (w, h) != (expect, expect):
                bad_icons.append(f"{folder}/{name}:{w}x{h}!= {expect}x{expect}")
    record("Launcher icons (15 valid PNGs across 5 densities)", not bad_icons, str(bad_icons) if bad_icons else "15/15 valid")

    wf = open(os.path.join(ROOT, ".github", "workflows", "build-apk.yml"), encoding="utf-8").read()
    gradle_props = open(os.path.join(ROOT, "android", "gradle", "wrapper", "gradle-wrapper.properties"), encoding="utf-8").read()
    vars_gradle = open(os.path.join(ROOT, "android", "variables.gradle"), encoding="utf-8").read()
    record("GitHub Actions workflow & Gradle config",
           "java-version: 21" in wf and "./gradlew assembleDebug" in wf and "dist/NES-Pocket.apk" in wf
           and "gradle-8.11.1" in gradle_props and "compileSdkVersion = 35" in vars_gradle,
           "Java 21 / Gradle 8.11.1 / compileSdk 35 / dist/NES-Pocket.apk")


def main():
    test_server_protocol()
    test_java_and_protocol_parity()
    test_zero_cdn_and_dom_ids()
    test_vendor_assets()
    test_android_config_icons_and_ci()
    print(f"\nSummary: {len(CHECKS) - len(FAILURES)}/{len(CHECKS)} checks passed.")
    if FAILURES:
        sys.exit(1)


if __name__ == "__main__":
    main()
