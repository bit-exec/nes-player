import base64
import hashlib
import json
import os
import socket
import struct
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_PLAYERS = 4
SERVER_PORT = 8000
LOCK = threading.Lock()
ROOMS = {}  # code -> {"host": ep|None, "pads": {cid: {...}}, "title": str, "reserveP1": bool, "zapper": bool}


def get_room(code):
    code = (code or "").strip().upper()
    if code not in ROOMS:
        ROOMS[code] = {
            "host": None,
            "pads": {},
            "title": "Waiting for game...",
            "reserveP1": False,
            "zapper": False,
        }
    return ROOMS[code]


def allowed_slots(reserve_p1):
    return [2, 3, 4] if reserve_p1 else [1, 2, 3, 4]


def pick_free_slot(room):
    used = {p["player"] for p in room["pads"].values()}
    for slot in allowed_slots(room["reserveP1"]):
        if slot not in used:
            return slot
    return None


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def ws_send(endpoint, payload):
    if not endpoint:
        return False
    try:
        raw = json.dumps(payload).encode("utf-8")
        n = len(raw)
        if n < 126:
            header = bytes([0x81, n])
        elif n < 65536:
            header = b"\x81\x7e" + struct.pack(">H", n)
        else:
            header = b"\x81\x7f" + struct.pack(">Q", n)
        with endpoint["lock"]:
            endpoint["sock"].sendall(header + raw)
        return True
    except Exception:
        return False


def ws_send_pong(endpoint, payload):
    try:
        n = len(payload)
        header = bytes([0x8A, n]) if n < 126 else (b"\x8a\x7e" + struct.pack(">H", n))
        with endpoint["lock"]:
            endpoint["sock"].sendall(header + payload)
    except Exception:
        pass


def ws_read_exact(rfile, n):
    data = rfile.read(n)
    if not data or len(data) < n:
        return None
    return data


def ws_recv(rfile, endpoint):
    chunks = []
    while True:
        hdr = ws_read_exact(rfile, 2)
        if not hdr:
            return None
        b1, b2 = hdr[0], hdr[1]
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F

        if length == 126:
            ext = ws_read_exact(rfile, 2)
            if not ext:
                return None
            length = struct.unpack(">H", ext)[0]
        elif length == 127:
            ext = ws_read_exact(rfile, 8)
            if not ext:
                return None
            length = struct.unpack(">Q", ext)[0]

        mask = ws_read_exact(rfile, 4) if masked else None
        if masked and not mask:
            return None

        payload = ws_read_exact(rfile, length) if length else b""
        if length and payload is None:
            return None

        if masked and payload:
            payload = bytes(payload[i] ^ mask[i & 3] for i in range(length))

        if opcode == 0x8:  # Close
            return None
        if opcode == 0x9:  # Ping
            ws_send_pong(endpoint, payload)
            continue
        if opcode == 0xA:  # Pong
            continue

        chunks.append(payload)
        if fin:
            return b"".join(chunks).decode("utf-8", errors="ignore")


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        _, exc, _ = sys.exc_info()
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError, TimeoutError, OSError)):
            return
        super().handle_error(request, client_address)


class NesHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def send_json(self, obj, status=200):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, fmt, *args):
        if args and any(x in str(args[0]) for x in ("/api/", "/ws")):
            return
        super().log_message(fmt, *args)

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError, TimeoutError, OSError):
            self.close_connection = True

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)

        if parsed.path == "/api/health":
            port = self.server.server_address[1] if hasattr(self, "server") else SERVER_PORT
            return self.send_json({
                "ok": True,
                "ws": True,
                "ip": get_lan_ip(),
                "port": port,
                "host": "python",
            })

        if parsed.path == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.handle_ws(parse_qs(parsed.query))

        return super().do_GET()

    def handle_ws(self, qs):
        key = (self.headers.get("Sec-WebSocket-Key") or "").strip()
        if not key:
            return self.send_error(400, "Missing WebSocket key")

        accept = base64.b64encode(hashlib.sha1((key + WS_MAGIC).encode("ascii")).digest()).decode("ascii")
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.connection.sendall(response.encode("ascii"))
        self.close_connection = True

        role = (qs.get("role", [""])[0]).strip().lower()
        code = (qs.get("room", [""])[0]).strip().upper()
        cid = (qs.get("cid", [""])[0]).strip() or f"p-{threading.get_ident()}"
        reserve_q = (qs.get("reserveP1", [""])[0]).strip().lower()
        if not code:
            return

        endpoint = {"sock": self.connection, "lock": threading.Lock()}
        if role == "host":
            reserve_p1 = reserve_q in ("1", "true", "yes") if reserve_q else None
            self.run_host_ws(code, endpoint, reserve_p1)
        elif role == "pad":
            self.run_pad_ws(code, cid, endpoint)

    def apply_reserve_p1(self, room, endpoint, value):
        reassigned = []
        releases = []
        was_rewinding = False
        with LOCK:
            room["reserveP1"] = bool(value)
            if room["reserveP1"]:
                for pad in room["pads"].values():
                    if pad["player"] == 1:
                        used = {p["player"] for p in room["pads"].values()}
                        new_slot = next((s for s in (2, 3, 4) if s not in used), None)
                        if new_slot is not None:
                            for b in list(pad["held"]):
                                releases.append((1, b))
                            pad["held"].clear()
                            if pad.get("rewinding"):
                                was_rewinding = True
                                pad["rewinding"] = False
                            pad["player"] = new_slot
                            reassigned.append((pad, new_slot))
            players = sorted(p["player"] for p in room["pads"].values())
            title = room["title"]
            zapper = room["zapper"]
            reserve_val = room["reserveP1"]

        for p, b in releases:
            ws_send(endpoint, {"t": "btn", "p": p, "b": b, "d": 0})
        if was_rewinding:
            ws_send(endpoint, {"t": "cmd", "c": "rewind", "d": 0})
        for pad, new_slot in reassigned:
            ws_send(pad, {"t": "assign", "player": new_slot, "title": title, "zapper": zapper})
        ws_send(endpoint, {"t": "sync", "players": players, "reserveP1": reserve_val})

    def rotate_players(self, room, endpoint):
        releases = []
        was_rewinding = False
        with LOCK:
            pads = sorted(room["pads"].values(), key=lambda p: p["player"])
            pool = allowed_slots(room["reserveP1"])
            for pad in pads:
                for b in list(pad["held"]):
                    releases.append((pad["player"], b))
                pad["held"].clear()
                if pad.get("rewinding"):
                    was_rewinding = True
                    pad["rewinding"] = False

            if len(pads) == 1:
                cur = pads[0]["player"]
                idx = pool.index(cur) if cur in pool else -1
                pads[0]["player"] = pool[(idx + 1) % len(pool)]
            elif len(pads) >= 2:
                if len(pads) == 2 and not room["reserveP1"]:
                    pads[0]["player"], pads[1]["player"] = pads[1]["player"], pads[0]["player"]
                else:
                    old_slots = [p["player"] for p in pads]
                    for i, pad in enumerate(pads):
                        pad["player"] = old_slots[(i + 1) % len(old_slots)]

            players = sorted(p["player"] for p in pads)
            title = room["title"]
            zapper = room["zapper"]
            reserve_val = room["reserveP1"]

        for p, b in releases:
            ws_send(endpoint, {"t": "btn", "p": p, "b": b, "d": 0})
        if was_rewinding:
            ws_send(endpoint, {"t": "cmd", "c": "rewind", "d": 0})
        for pad in pads:
            ws_send(pad, {"t": "assign", "player": pad["player"], "title": title, "zapper": zapper})
        ws_send(endpoint, {"t": "sync", "players": players, "reserveP1": reserve_val})

    def run_host_ws(self, code, endpoint, reserve_p1=None):
        with LOCK:
            room = get_room(code)
            room["host"] = endpoint
            if reserve_p1 is not None:
                room["reserveP1"] = bool(reserve_p1)
            players = sorted(p["player"] for p in room["pads"].values())
            reserve_val = room["reserveP1"]
        ws_send(endpoint, {"t": "sync", "players": players, "reserveP1": reserve_val})

        try:
            while True:
                text = ws_recv(self.rfile, endpoint)
                if text is None:
                    break
                try:
                    msg = json.loads(text)
                except Exception:
                    continue

                t = msg.get("t")
                if t == "title":
                    title = msg.get("title") or "Waiting for game..."
                    with LOCK:
                        room["title"] = title
                        pads = list(room["pads"].values())
                    for pad in pads:
                        ws_send(pad, {"t": "game", "title": title})

                elif t == "zapper":
                    val = bool(msg.get("v"))
                    with LOCK:
                        room["zapper"] = val
                        pads = list(room["pads"].values())
                    for pad in pads:
                        ws_send(pad, {"t": "zapper", "v": val})

                elif t == "reserveP1":
                    self.apply_reserve_p1(room, endpoint, bool(msg.get("v")))

                elif t in ("rotate", "swap"):
                    self.rotate_players(room, endpoint)
        finally:
            with LOCK:
                if room["host"] is endpoint:
                    room["host"] = None

    def run_pad_ws(self, code, cid, endpoint):
        with LOCK:
            room = get_room(code)
            if cid in room["pads"]:
                old = room["pads"].pop(cid)
                slot = old["player"]
                if room["reserveP1"] and slot == 1:
                    slot = pick_free_slot(room)
            else:
                slot = pick_free_slot(room)
            if not slot:
                ws_send(endpoint, {"t": "full"})
                return
            pad_entry = {**endpoint, "player": slot, "held": set(), "rewinding": False}
            room["pads"][cid] = pad_entry
            host = room["host"]
            title = room["title"]
            zapper = room["zapper"]

        ws_send(pad_entry, {"t": "assign", "player": slot, "title": title, "zapper": zapper})
        ws_send(host, {"t": "join", "p": slot})

        try:
            while True:
                text = ws_recv(self.rfile, pad_entry)
                if text is None:
                    break
                try:
                    msg = json.loads(text)
                except Exception:
                    continue

                t = msg.get("t")
                with LOCK:
                    host = room["host"]
                    player = pad_entry["player"]

                if t == "btn":
                    b = msg.get("b")
                    d = 1 if msg.get("d") else 0
                    if d:
                        pad_entry["held"].add(b)
                    else:
                        pad_entry["held"].discard(b)
                    ws_send(host, {"t": "btn", "p": player, "b": b, "d": d})

                elif t == "releaseAll":
                    for b in list(pad_entry["held"]):
                        ws_send(host, {"t": "btn", "p": player, "b": b, "d": 0})
                    pad_entry["held"].clear()
                    if pad_entry.get("rewinding"):
                        pad_entry["rewinding"] = False
                        ws_send(host, {"t": "cmd", "c": "rewind", "d": 0})

                elif t == "cmd" and player == 1:
                    c = msg.get("c")
                    if c == "rewind":
                        d = 1 if msg.get("d") else 0
                        pad_entry["rewinding"] = bool(d)
                        ws_send(host, {"t": "cmd", "c": "rewind", "d": d})
                    else:
                        ws_send(host, {"t": "cmd", "c": c})

                elif t == "aim":
                    ws_send(host, {
                        "t": "aim",
                        "p": player,
                        "x": float(msg.get("x", 0.5)),
                        "y": float(msg.get("y", 0.5)),
                    })

                elif t == "fire":
                    ws_send(host, {
                        "t": "fire",
                        "p": player,
                        "x": float(msg.get("x", 0.5)),
                        "y": float(msg.get("y", 0.5)),
                        "d": 1 if msg.get("d") else 0,
                        "offscreen": bool(msg.get("offscreen", False)),
                    })
        finally:
            with LOCK:
                if room["pads"].get(cid) is pad_entry:
                    room["pads"].pop(cid, None)
                    host = room["host"]
                    player = pad_entry["player"]
                    held = list(pad_entry["held"])
                    was_rewinding = bool(pad_entry.get("rewinding"))
                else:
                    host, player, held, was_rewinding = None, None, [], False
            for b in held:
                ws_send(host, {"t": "btn", "p": player, "b": b, "d": 0})
            if was_rewinding:
                ws_send(host, {"t": "cmd", "c": "rewind", "d": 0})
            if player:
                ws_send(host, {"t": "leave", "p": player})


if __name__ == "__main__":
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    port = SERVER_PORT
    ip = get_lan_ip()
    server = QuietThreadingHTTPServer(("0.0.0.0", port), NesHandler)
    print(f"\n  NES Pocket running (WebSocket 4-Player + Zapper low-latency mode)!")
    print(f"  Open on laptop: http://{ip}:{port}\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
