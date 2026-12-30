package com.nespocket.app;

import android.app.Activity;
import android.content.res.AssetManager;
import android.util.Base64;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "LocalHost")
public class LocalHostPlugin extends Plugin {
    private static final String WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private final Object serverLock = new Object();
    private final Object roomsLock = new Object();
    private final Map<String, Room> rooms = new ConcurrentHashMap<>();

    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private int activePort = 0;

    private static final class Endpoint {
        final Socket socket;
        final OutputStream out;
        final Object writeLock = new Object();

        Endpoint(Socket socket, OutputStream out) {
            this.socket = socket;
            this.out = out;
        }
    }

    private static final class PadEntry {
        final String cid;
        final Endpoint endpoint;
        int player;
        final Set<String> held = new HashSet<>();
        boolean rewinding = false;

        PadEntry(String cid, Endpoint endpoint, int player) {
            this.cid = cid;
            this.endpoint = endpoint;
            this.player = player;
        }
    }

    private static final class Room {
        Endpoint host = null;
        final Map<String, PadEntry> pads = new HashMap<>();
        String title = "Waiting for game...";
        boolean reserveP1 = false;
        boolean zapper = false;
    }

    private static final class IfaceIp {
        final String name;
        final String ip;
        final int priority;

        IfaceIp(String name, String ip, int priority) {
            this.name = name;
            this.ip = ip;
            this.priority = priority;
        }
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        int requestedPort = call.getInt("port", 8000);
        synchronized (serverLock) {
            if (running && serverSocket != null && !serverSocket.isClosed()) {
                call.resolve(buildInfoJson());
                return;
            }

            ServerSocket bound = null;
            int boundPort = 0;
            for (int p = requestedPort; p <= Math.max(requestedPort, 8010); p++) {
                try {
                    ServerSocket candidate = new ServerSocket();
                    candidate.setReuseAddress(true);
                    candidate.bind(new InetSocketAddress("0.0.0.0", p));
                    bound = candidate;
                    boundPort = p;
                    break;
                } catch (IOException ignored) {
                }
            }

            if (bound == null) {
                call.reject("Could not bind local server on ports " + requestedPort + "-8010");
                return;
            }

            serverSocket = bound;
            activePort = boundPort;
            running = true;
            executor = Executors.newCachedThreadPool();

            final ServerSocket acceptSocket = serverSocket;
            Thread acceptThread = new Thread(() -> acceptLoop(acceptSocket), "NesPocket-Accept");
            acceptThread.setDaemon(true);
            acceptThread.start();

            call.resolve(buildInfoJson());
        }
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        shutdownServer();
        call.resolve(buildInfoJson());
    }

    @PluginMethod
    public void getServerInfo(PluginCall call) {
        call.resolve(buildInfoJson());
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            WindowCompat.setDecorFitsSystemWindows(activity.getWindow(), !enabled);
            WindowInsetsControllerCompat controller =
                    new WindowInsetsControllerCompat(activity.getWindow(), activity.getWindow().getDecorView());
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            );
            if (enabled) {
                controller.hide(WindowInsetsCompat.Type.systemBars());
            } else {
                controller.show(WindowInsetsCompat.Type.systemBars());
            }
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        shutdownServer();
        super.handleOnDestroy();
    }

    private void shutdownServer() {
        synchronized (serverLock) {
            running = false;
            if (serverSocket != null) {
                try {
                    serverSocket.close();
                } catch (IOException ignored) {
                }
                serverSocket = null;
            }
            activePort = 0;
            if (executor != null) {
                executor.shutdownNow();
                executor = null;
            }
        }
        synchronized (roomsLock) {
            for (Room room : rooms.values()) {
                closeEndpointQuietly(room.host);
                for (PadEntry pad : room.pads.values()) {
                    closeEndpointQuietly(pad.endpoint);
                }
            }
            rooms.clear();
        }
    }

    private JSObject buildInfoJson() {
        List<String> ips = detectLocalIps();
        String primaryIp = ips.isEmpty() ? "127.0.0.1" : ips.get(0);
        JSArray ipsArr = new JSArray();
        for (String ip : ips) {
            ipsArr.put(ip);
        }
        JSObject obj = new JSObject();
        obj.put("running", running);
        obj.put("ip", primaryIp);
        obj.put("ips", ipsArr);
        obj.put("port", activePort);
        obj.put("url", running && activePort > 0 ? ("http://" + primaryIp + ":" + activePort) : "");
        return obj;
    }

    private static int interfacePriority(String name, String ip) {
        String n = name == null ? "" : name.toLowerCase(Locale.US);
        // Prioritize Android hotspot interfaces, then Wi-Fi, then private IPv4 subnets
        if (n.startsWith("ap") || n.startsWith("swlan") || n.startsWith("softap") || n.startsWith("wlan_ap")) {
            return 0;
        }
        if (n.startsWith("wlan") || n.startsWith("wifi") || n.startsWith("eth")) {
            return 1;
        }
        if (n.contains("rndis") || n.contains("usb") || n.contains("tether")) {
            return 2;
        }
        if (ip.startsWith("192.168.")) return 3;
        if (ip.startsWith("10.")) return 4;
        if (is172Private(ip)) return 5;
        return 10;
    }

    private static boolean is172Private(String ip) {
        if (!ip.startsWith("172.")) return false;
        String[] parts = ip.split("\\.");
        if (parts.length < 2) return false;
        try {
            int second = Integer.parseInt(parts[1]);
            return second >= 16 && second <= 31;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private List<String> detectLocalIps() {
        List<IfaceIp> found = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            if (ifaces != null) {
                while (ifaces.hasMoreElements()) {
                    NetworkInterface iface = ifaces.nextElement();
                    if (!iface.isUp() || iface.isLoopback() || iface.isVirtual()) {
                        continue;
                    }
                    String name = iface.getName();
                    if (name != null) {
                        String low = name.toLowerCase(Locale.US);
                        if (low.startsWith("rmnet")
                                || low.startsWith("v4-rmnet")
                                || low.startsWith("ccmni")
                                || low.startsWith("tun")
                                || low.startsWith("ppp")
                                || low.equals("lo")
                                || low.startsWith("dummy")
                                || low.startsWith("clat")
                                || low.startsWith("ipsec")) {
                            continue;
                        }
                    }
                    Enumeration<InetAddress> addrs = iface.getInetAddresses();
                    while (addrs.hasMoreElements()) {
                        InetAddress addr = addrs.nextElement();
                        if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && !addr.isLinkLocalAddress()) {
                            String ip = addr.getHostAddress();
                            if (ip != null) {
                                found.add(new IfaceIp(name, ip, interfacePriority(name, ip)));
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        Collections.sort(found, Comparator.comparingInt(a -> a.priority));
        List<String> result = new ArrayList<>();
        for (IfaceIp item : found) {
            if (!result.contains(item.ip)) {
                result.add(item.ip);
            }
        }
        return result;
    }

    private void acceptLoop(ServerSocket socket) {
        while (running && !socket.isClosed()) {
            try {
                Socket client = socket.accept();
                ExecutorService pool = executor;
                if (pool != null && !pool.isShutdown()) {
                    pool.execute(() -> handleClient(client));
                } else {
                    client.close();
                }
            } catch (IOException e) {
                if (!running || socket.isClosed()) {
                    break;
                }
            }
        }
    }

    private void handleClient(Socket socket) {
        try {
            socket.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            String requestLine = readAsciiLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                socket.close();
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String rawTarget = parts[1];

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readAsciiLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String hName = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    String hVal = line.substring(colon + 1).trim();
                    headers.put(hName, hVal);
                }
            }

            String path = rawTarget;
            String query = "";
            int qIdx = rawTarget.indexOf('?');
            if (qIdx >= 0) {
                path = rawTarget.substring(0, qIdx);
                query = rawTarget.substring(qIdx + 1);
            }

            if ("OPTIONS".equals(method)) {
                sendOptions(out);
                socket.close();
                return;
            }

            if ("/api/health".equals(path)) {
                List<String> ips = detectLocalIps();
                String primaryIp = ips.isEmpty() ? "127.0.0.1" : ips.get(0);
                JSONObject obj = new JSONObject();
                obj.put("ok", true);
                obj.put("ws", true);
                obj.put("ip", primaryIp);
                obj.put("port", activePort);
                obj.put("host", "android");
                sendJson(out, 200, obj.toString());
                socket.close();
                return;
            }

            String upgrade = headers.get("upgrade");
            if ("/ws".equals(path) && upgrade != null && "websocket".equalsIgnoreCase(upgrade)) {
                socket.setSoTimeout(0);
                handleWebSocket(socket, in, out, headers, parseQuery(query));
                return;
            }

            if ("GET".equals(method) || "HEAD".equals(method)) {
                serveStaticAsset(out, path, "HEAD".equals(method));
                socket.close();
                return;
            }

            sendText(out, 405, "Method Not Allowed");
            socket.close();
        } catch (Exception ignored) {
            try {
                socket.close();
            } catch (IOException ignored2) {
            }
        }
    }

    private void serveStaticAsset(OutputStream out, String rawPath, boolean headOnly) throws IOException {
        String decoded;
        try {
            decoded = URLDecoder.decode(rawPath, "UTF-8");
        } catch (Exception e) {
            decoded = rawPath;
        }
        if (decoded == null || decoded.isEmpty() || "/".equals(decoded)) {
            decoded = "/index.html";
        }
        while (decoded.startsWith("/")) {
            decoded = decoded.substring(1);
        }
        if (decoded.isEmpty()) {
            decoded = "index.html";
        }
        // Prevent path traversal
        if (decoded.contains("..") || decoded.contains("\\") || decoded.startsWith("/")) {
            sendText(out, 403, "Forbidden");
            return;
        }

        AssetManager assets = getContext().getAssets();
        byte[] data;
        try (InputStream assetIn = assets.open("public/" + decoded)) {
            data = readAllBytes(assetIn);
        } catch (IOException e) {
            sendText(out, 404, "Not Found");
            return;
        }

        String mime = guessMimeType(decoded);
        String header = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: " + mime + "\r\n"
                + "Content-Length: " + data.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        if (!headOnly) {
            out.write(data);
        }
        out.flush();
    }

    private static String guessMimeType(String path) {
        String low = path.toLowerCase(Locale.US);
        if (low.endsWith(".html") || low.endsWith(".htm")) return "text/html; charset=utf-8";
        if (low.endsWith(".css")) return "text/css; charset=utf-8";
        if (low.endsWith(".js") || low.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (low.endsWith(".wasm")) return "application/wasm";
        if (low.endsWith(".json")) return "application/json; charset=utf-8";
        if (low.endsWith(".png")) return "image/png";
        if (low.endsWith(".svg")) return "image/svg+xml";
        if (low.endsWith(".ico")) return "image/x-icon";
        return "application/octet-stream";
    }

    private static void sendOptions(OutputStream out) throws IOException {
        String res = "HTTP/1.1 204 No Content\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
                + "Access-Control-Allow-Headers: Content-Type\r\n"
                + "Connection: close\r\n\r\n";
        out.write(res.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void sendJson(OutputStream out, int status, String json) throws IOException {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " OK\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static void sendText(OutputStream out, int status, String text) throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " " + text + "\r\n"
                + "Content-Type: text/plain; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private void handleWebSocket(
            Socket socket,
            InputStream in,
            OutputStream out,
            Map<String, String> headers,
            Map<String, String> qs
    ) throws Exception {
        String key = headers.get("sec-websocket-key");
        if (key == null || key.isEmpty()) {
            sendText(out, 400, "Missing WebSocket key");
            socket.close();
            return;
        }

        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        byte[] digest = sha1.digest((key + WS_MAGIC).getBytes(StandardCharsets.US_ASCII));
        String accept = Base64.encodeToString(digest, Base64.NO_WRAP);

        String response = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
        socket.setTcpNoDelay(true);
        out.write(response.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        String role = qs.containsKey("role") ? qs.get("role").trim().toLowerCase(Locale.US) : "";
        String code = qs.containsKey("room") ? qs.get("room").trim().toUpperCase(Locale.US) : "";
        String cid = qs.containsKey("cid") && !qs.get("cid").trim().isEmpty()
                ? qs.get("cid").trim()
                : ("p-" + Thread.currentThread().getId());
        String reserveQ = qs.containsKey("reserveP1") ? qs.get("reserveP1").trim().toLowerCase(Locale.US) : "";

        if (code.isEmpty()) {
            socket.close();
            return;
        }

        Endpoint endpoint = new Endpoint(socket, out);
        try {
            if ("host".equals(role)) {
                Boolean reserveParam = reserveQ.isEmpty()
                        ? null
                        : ("1".equals(reserveQ) || "true".equals(reserveQ) || "yes".equals(reserveQ));
                runHostWs(code, endpoint, in, reserveParam);
            } else if ("pad".equals(role)) {
                runPadWs(code, cid, endpoint, in);
            }
        } finally {
            closeEndpointQuietly(endpoint);
        }
    }

    private Room getOrCreateRoom(String code) {
        Room room = rooms.get(code);
        if (room == null) {
            room = new Room();
            rooms.put(code, room);
        }
        return room;
    }

    private static int[] allowedSlots(boolean reserveP1) {
        return reserveP1 ? new int[]{2, 3, 4} : new int[]{1, 2, 3, 4};
    }

    private static Integer pickFreeSlot(Room room) {
        Set<Integer> used = new HashSet<>();
        for (PadEntry pad : room.pads.values()) {
            used.add(pad.player);
        }
        for (int s : allowedSlots(room.reserveP1)) {
            if (!used.contains(s)) return s;
        }
        return null;
    }

    private static JSONArray sortedPlayersJson(Room room) {
        List<Integer> list = new ArrayList<>();
        for (PadEntry pad : room.pads.values()) {
            list.add(pad.player);
        }
        Collections.sort(list);
        JSONArray arr = new JSONArray();
        for (Integer p : list) {
            arr.put(p);
        }
        return arr;
    }

    private void applyReserveP1(Room room, Endpoint hostEp, boolean value) {
        List<PadEntry> reassigned = new ArrayList<>();
        List<String> releaseBtns = new ArrayList<>();
        boolean wasRewinding = false;
        JSONArray players;
        String title;
        boolean zapper;

        synchronized (roomsLock) {
            room.reserveP1 = value;
            if (room.reserveP1) {
                for (PadEntry pad : room.pads.values()) {
                    if (pad.player == 1) {
                        Set<Integer> used = new HashSet<>();
                        for (PadEntry other : room.pads.values()) used.add(other.player);
                        Integer nextSlot = null;
                        for (int s : new int[]{2, 3, 4}) {
                            if (!used.contains(s)) {
                                nextSlot = s;
                                break;
                            }
                        }
                        if (nextSlot != null) {
                            releaseBtns.addAll(pad.held);
                            pad.held.clear();
                            if (pad.rewinding) {
                                wasRewinding = true;
                                pad.rewinding = false;
                            }
                            pad.player = nextSlot;
                            reassigned.add(pad);
                        }
                    }
                }
            }
            players = sortedPlayersJson(room);
            title = room.title;
            zapper = room.zapper;
        }

        for (String b : releaseBtns) {
            wsSendBtn(hostEp, 1, b, 0);
        }
        if (wasRewinding) {
            wsSendRewind(hostEp, 0);
        }
        for (PadEntry pad : reassigned) {
            wsSendAssign(pad.endpoint, pad.player, title, zapper);
        }
        wsSendSync(hostEp, players, value);
    }

    private void rotatePlayers(Room room, Endpoint hostEp) {
        List<int[]> releasePlayerIdx = new ArrayList<>();
        List<String> releaseBtns = new ArrayList<>();
        List<PadEntry> pads;
        boolean wasRewinding = false;
        JSONArray players;
        String title;
        boolean zapper;
        boolean reserveVal;

        synchronized (roomsLock) {
            pads = new ArrayList<>(room.pads.values());
            Collections.sort(pads, Comparator.comparingInt(p -> p.player));
            int[] pool = allowedSlots(room.reserveP1);

            for (PadEntry pad : pads) {
                for (String b : pad.held) {
                    releasePlayerIdx.add(new int[]{pad.player});
                    releaseBtns.add(b);
                }
                pad.held.clear();
                if (pad.rewinding) {
                    wasRewinding = true;
                    pad.rewinding = false;
                }
            }

            if (pads.size() == 1) {
                int cur = pads.get(0).player;
                int idx = -1;
                for (int i = 0; i < pool.length; i++) {
                    if (pool[i] == cur) {
                        idx = i;
                        break;
                    }
                }
                pads.get(0).player = pool[(idx + 1) % pool.length];
            } else if (pads.size() >= 2) {
                if (pads.size() == 2 && !room.reserveP1) {
                    int tmp = pads.get(0).player;
                    pads.get(0).player = pads.get(1).player;
                    pads.get(1).player = tmp;
                } else {
                    int[] oldSlots = new int[pads.size()];
                    for (int i = 0; i < pads.size(); i++) oldSlots[i] = pads.get(i).player;
                    for (int i = 0; i < pads.size(); i++) {
                        pads.get(i).player = oldSlots[(i + 1) % oldSlots.length];
                    }
                }
            }

            players = sortedPlayersJson(room);
            title = room.title;
            zapper = room.zapper;
            reserveVal = room.reserveP1;
        }

        for (int i = 0; i < releaseBtns.size(); i++) {
            wsSendBtn(hostEp, releasePlayerIdx.get(i)[0], releaseBtns.get(i), 0);
        }
        if (wasRewinding) {
            wsSendRewind(hostEp, 0);
        }
        for (PadEntry pad : pads) {
            wsSendAssign(pad.endpoint, pad.player, title, zapper);
        }
        wsSendSync(hostEp, players, reserveVal);
    }

    private void runHostWs(String code, Endpoint endpoint, InputStream in, Boolean reserveParam) {
        Room room;
        Endpoint oldHost = null;
        JSONArray players;
        boolean reserveVal;
        synchronized (roomsLock) {
            room = getOrCreateRoom(code);
            if (room.host != null && room.host != endpoint) {
                oldHost = room.host;
            }
            room.host = endpoint;
            if (reserveParam != null) {
                room.reserveP1 = reserveParam;
            }
            players = sortedPlayersJson(room);
            reserveVal = room.reserveP1;
        }
        if (oldHost != null) {
            closeEndpointQuietly(oldHost);
        }
        wsSendSync(endpoint, players, reserveVal);

        try {
            while (running) {
                String text = wsRecv(in, endpoint);
                if (text == null) break;
                JSONObject msg;
                try {
                    msg = new JSONObject(text);
                } catch (Exception ignored) {
                    continue;
                }

                String t = msg.optString("t", "");
                if ("title".equals(t)) {
                    String title = msg.optString("title", "Waiting for game...");
                    if (title.isEmpty()) title = "Waiting for game...";
                    List<PadEntry> pads;
                    synchronized (roomsLock) {
                        room.title = title;
                        pads = new ArrayList<>(room.pads.values());
                    }
                    JSONObject outMsg = new JSONObject();
                    try {
                        outMsg.put("t", "game");
                        outMsg.put("title", title);
                    } catch (Exception ignored) {
                    }
                    for (PadEntry pad : pads) {
                        wsSend(pad.endpoint, outMsg);
                    }
                } else if ("zapper".equals(t)) {
                    boolean val = msg.optBoolean("v", false);
                    List<PadEntry> pads;
                    synchronized (roomsLock) {
                        room.zapper = val;
                        pads = new ArrayList<>(room.pads.values());
                    }
                    JSONObject outMsg = new JSONObject();
                    try {
                        outMsg.put("t", "zapper");
                        outMsg.put("v", val);
                    } catch (Exception ignored) {
                    }
                    for (PadEntry pad : pads) {
                        wsSend(pad.endpoint, outMsg);
                    }
                } else if ("reserveP1".equals(t)) {
                    applyReserveP1(room, endpoint, msg.optBoolean("v", false));
                } else if ("rotate".equals(t) || "swap".equals(t)) {
                    rotatePlayers(room, endpoint);
                }
            }
        } finally {
            synchronized (roomsLock) {
                if (room.host == endpoint) {
                    room.host = null;
                }
            }
        }
    }

    private void runPadWs(String code, String cid, Endpoint endpoint, InputStream in) {
        Room room;
        PadEntry padEntry;
        Endpoint oldPadEp = null;
        Endpoint host;
        String title;
        boolean zapper;

        synchronized (roomsLock) {
            room = getOrCreateRoom(code);
            Integer slot;
            if (room.pads.containsKey(cid)) {
                PadEntry old = room.pads.remove(cid);
                oldPadEp = old.endpoint;
                slot = old.player;
                if (room.reserveP1 && slot == 1) {
                    slot = pickFreeSlot(room);
                }
            } else {
                slot = pickFreeSlot(room);
            }
            if (slot == null) {
                if (oldPadEp != null) {
                    closeEndpointQuietly(oldPadEp);
                }
                JSONObject full = new JSONObject();
                try {
                    full.put("t", "full");
                } catch (Exception ignored) {
                }
                wsSend(endpoint, full);
                return;
            }
            padEntry = new PadEntry(cid, endpoint, slot);
            room.pads.put(cid, padEntry);
            host = room.host;
            title = room.title;
            zapper = room.zapper;
        }

        if (oldPadEp != null && oldPadEp != endpoint) {
            closeEndpointQuietly(oldPadEp);
        }
        wsSendAssign(endpoint, padEntry.player, title, zapper);
        wsSendJoinLeave(host, "join", padEntry.player);

        try {
            while (running) {
                String text = wsRecv(in, endpoint);
                if (text == null) break;
                JSONObject msg;
                try {
                    msg = new JSONObject(text);
                } catch (Exception ignored) {
                    continue;
                }

                String t = msg.optString("t", "");
                Endpoint curHost;
                int player;
                synchronized (roomsLock) {
                    curHost = room.host;
                    player = padEntry.player;
                }

                if ("btn".equals(t)) {
                    String b = msg.optString("b", "");
                    int d = msg.optInt("d", 0) != 0 ? 1 : 0;
                    synchronized (roomsLock) {
                        if (d == 1) padEntry.held.add(b);
                        else padEntry.held.remove(b);
                    }
                    wsSendBtn(curHost, player, b, d);
                } else if ("releaseAll".equals(t)) {
                    List<String> heldCopy;
                    boolean wasRewinding;
                    synchronized (roomsLock) {
                        heldCopy = new ArrayList<>(padEntry.held);
                        padEntry.held.clear();
                        wasRewinding = padEntry.rewinding;
                        padEntry.rewinding = false;
                    }
                    for (String b : heldCopy) {
                        wsSendBtn(curHost, player, b, 0);
                    }
                    if (wasRewinding) {
                        wsSendRewind(curHost, 0);
                    }
                } else if ("cmd".equals(t) && player == 1) {
                    String c = msg.optString("c", "");
                    if ("rewind".equals(c)) {
                        int d = msg.optInt("d", 0) != 0 ? 1 : 0;
                        synchronized (roomsLock) {
                            padEntry.rewinding = (d == 1);
                        }
                        wsSendRewind(curHost, d);
                    } else {
                        JSONObject cmdMsg = new JSONObject();
                        try {
                            cmdMsg.put("t", "cmd");
                            cmdMsg.put("c", c);
                        } catch (Exception ignored) {
                        }
                        wsSend(curHost, cmdMsg);
                    }
                } else if ("aim".equals(t)) {
                    JSONObject aimMsg = new JSONObject();
                    try {
                        aimMsg.put("t", "aim");
                        aimMsg.put("p", player);
                        aimMsg.put("x", msg.optDouble("x", 0.5));
                        aimMsg.put("y", msg.optDouble("y", 0.5));
                    } catch (Exception ignored) {
                    }
                    wsSend(curHost, aimMsg);
                } else if ("fire".equals(t)) {
                    JSONObject fireMsg = new JSONObject();
                    try {
                        fireMsg.put("t", "fire");
                        fireMsg.put("p", player);
                        fireMsg.put("x", msg.optDouble("x", 0.5));
                        fireMsg.put("y", msg.optDouble("y", 0.5));
                        fireMsg.put("d", msg.optInt("d", 0) != 0 ? 1 : 0);
                        fireMsg.put("offscreen", msg.optBoolean("offscreen", false));
                    } catch (Exception ignored) {
                    }
                    wsSend(curHost, fireMsg);
                }
            }
        } finally {
            Endpoint curHost = null;
            int player = 0;
            List<String> heldCopy = Collections.emptyList();
            boolean wasRewinding = false;
            synchronized (roomsLock) {
                if (room.pads.get(cid) == padEntry) {
                    room.pads.remove(cid);
                    curHost = room.host;
                    player = padEntry.player;
                    heldCopy = new ArrayList<>(padEntry.held);
                    wasRewinding = padEntry.rewinding;
                }
            }
            for (String b : heldCopy) {
                wsSendBtn(curHost, player, b, 0);
            }
            if (wasRewinding) {
                wsSendRewind(curHost, 0);
            }
            if (player > 0) {
                wsSendJoinLeave(curHost, "leave", player);
            }
        }
    }

    private static void wsSendSync(Endpoint ep, JSONArray players, boolean reserveP1) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("t", "sync");
            obj.put("players", players);
            obj.put("reserveP1", reserveP1);
        } catch (Exception ignored) {
        }
        wsSend(ep, obj);
    }

    private static void wsSendAssign(Endpoint ep, int player, String title, boolean zapper) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("t", "assign");
            obj.put("player", player);
            obj.put("title", title);
            obj.put("zapper", zapper);
        } catch (Exception ignored) {
        }
        wsSend(ep, obj);
    }

    private static void wsSendJoinLeave(Endpoint ep, String type, int player) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("t", type);
            obj.put("p", player);
        } catch (Exception ignored) {
        }
        wsSend(ep, obj);
    }

    private static void wsSendBtn(Endpoint ep, int player, String b, int d) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("t", "btn");
            obj.put("p", player);
            obj.put("b", b);
            obj.put("d", d);
        } catch (Exception ignored) {
        }
        wsSend(ep, obj);
    }

    private static void wsSendRewind(Endpoint ep, int d) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("t", "cmd");
            obj.put("c", "rewind");
            obj.put("d", d);
        } catch (Exception ignored) {
        }
        wsSend(ep, obj);
    }

    private static boolean wsSend(Endpoint ep, JSONObject payload) {
        if (ep == null || payload == null) return false;
        return wsSendRaw(ep, 0x81, payload.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static boolean wsSendRaw(Endpoint ep, int firstByte, byte[] raw) {
        if (ep == null) return false;
        try {
            int n = raw.length;
            byte[] header;
            if (n < 126) {
                header = new byte[]{(byte) firstByte, (byte) n};
            } else if (n < 65536) {
                header = new byte[]{
                        (byte) firstByte,
                        0x7e,
                        (byte) ((n >> 8) & 0xff),
                        (byte) (n & 0xff)
                };
            } else {
                header = new byte[10];
                header[0] = (byte) firstByte;
                header[1] = 0x7f;
                long len = n;
                for (int i = 0; i < 8; i++) {
                    header[2 + i] = (byte) ((len >> (56 - 8 * i)) & 0xff);
                }
            }
            synchronized (ep.writeLock) {
                ep.out.write(header);
                ep.out.write(raw);
                ep.out.flush();
            }
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    private static String wsRecv(InputStream in, Endpoint ep) {
        ByteArrayOutputStream chunks = new ByteArrayOutputStream();
        try {
            while (true) {
                byte[] hdr = readExact(in, 2);
                if (hdr == null) return null;

                int b1 = hdr[0] & 0xff;
                int b2 = hdr[1] & 0xff;
                boolean fin = (b1 & 0x80) != 0;
                int opcode = b1 & 0x0f;
                boolean masked = (b2 & 0x80) != 0;
                long length = b2 & 0x7f;

                if (length == 126) {
                    byte[] ext = readExact(in, 2);
                    if (ext == null) return null;
                    length = ((ext[0] & 0xff) << 8) | (ext[1] & 0xff);
                } else if (length == 127) {
                    byte[] ext = readExact(in, 8);
                    if (ext == null) return null;
                    length = 0;
                    for (int i = 0; i < 8; i++) {
                        length = (length << 8) | (ext[i] & 0xff);
                    }
                }

                if (length > 1024 * 1024) return null; // safety cap 1 MB

                byte[] mask = masked ? readExact(in, 4) : null;
                if (masked && mask == null) return null;

                byte[] payload = length > 0 ? readExact(in, (int) length) : new byte[0];
                if (length > 0 && payload == null) return null;

                if (masked && payload.length > 0) {
                    for (int i = 0; i < payload.length; i++) {
                        payload[i] = (byte) (payload[i] ^ mask[i & 3]);
                    }
                }

                if (opcode == 0x8) return null; // Close
                if (opcode == 0x9) { // Ping -> Pong
                    wsSendRaw(ep, 0x8A, payload);
                    continue;
                }
                if (opcode == 0xA) continue; // Pong

                chunks.write(payload);
                if (fin) {
                    return new String(chunks.toByteArray(), StandardCharsets.UTF_8);
                }
            }
        } catch (IOException e) {
            return null;
        }
    }

    private static byte[] readExact(InputStream in, int n) throws IOException {
        byte[] buf = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(buf, off, n - off);
            if (r < 0) return null;
            off += r;
        }
        return buf;
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int prev = -1;
        while (true) {
            int b = in.read();
            if (b == -1) {
                return baos.size() == 0 ? null : new String(baos.toByteArray(), StandardCharsets.ISO_8859_1);
            }
            if (b == '\n') {
                byte[] arr = baos.toByteArray();
                int len = (prev == '\r' && arr.length > 0) ? arr.length - 1 : arr.length;
                return new String(arr, 0, len, StandardCharsets.ISO_8859_1);
            }
            baos.write(b);
            prev = b;
            if (baos.size() > 8192) return null;
        }
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) return map;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            try {
                if (eq >= 0) {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    map.put(k, v);
                } else if (!pair.isEmpty()) {
                    map.put(URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {
            }
        }
        return map;
    }

    private static byte[] readAllBytes(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int r;
        while ((r = in.read(buf)) != -1) {
            out.write(buf, 0, r);
        }
        return out.toByteArray();
    }

    private static void closeEndpointQuietly(Endpoint ep) {
        if (ep == null) return;
        try {
            ep.socket.close();
        } catch (IOException ignored) {
        }
    }
}
