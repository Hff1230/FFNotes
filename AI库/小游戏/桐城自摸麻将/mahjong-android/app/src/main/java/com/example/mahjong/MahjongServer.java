package com.example.mahjong;

import android.content.Context;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * 桐城自摸麻将 - 安卓内嵌单端口（8081）HTTP + RFC 6455 WebSocket 服务器
 * 与 PC (majiang-server.js) 及 鸿蒙 (MahjongHostServer.ets) 协议 100% 互通，
 * 任意端接入 http://<android-ip>:8081 均可同桌联机游玩。
 */
public class MahjongServer {
    public static final int DEFAULT_PORT = 8081;
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private final Context appContext;
    private final int port;
    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private final ScheduledExecutorService scheduler = Executors.newScheduledThreadPool(2);
    private final Random random = new Random();

    private final Set<WsSession> allSessions = new CopyOnWriteArraySet<>();
    private final Map<String, GameTable> tables = new ConcurrentHashMap<>();
    private int tableCounter = 0;

    public MahjongServer(Context context) {
        this(context, DEFAULT_PORT);
    }

    public MahjongServer(Context context, int port) {
        this.appContext = context.getApplicationContext();
        this.port = port;
    }

    public void start() throws IOException {
        if (running) return;
        running = true;
        ensureEmptyTable();
        serverSocket = new ServerSocket(port);
        acceptThread = new Thread(() -> {
            while (running) {
                try {
                    Socket socket = serverSocket.accept();
                    socket.setTcpNoDelay(true);
                    Thread t = new Thread(() -> handleConnection(socket), "Mahjong-Client");
                    t.setDaemon(true);
                    t.start();
                } catch (IOException e) {
                    if (running) e.printStackTrace();
                }
            }
        }, "Mahjong-Accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public void stop() {
        running = false;
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) {}
            serverSocket = null;
        }
        for (WsSession s : allSessions) s.close();
        allSessions.clear();
        tables.clear();
        scheduler.shutdownNow();
    }

    public String getServerURL() {
        return "http://" + LanDiscovery.getLocalIpv4() + ":" + port;
    }

    public int getTableCount() {
        return tables.size();
    }

    public int getHumanPlayerCount() {
        int count = 0;
        for (GameTable t : tables.values()) {
            for (Player p : t.players.values()) {
                if (!p.isAI && p.session != null && p.session.isOpen()) count++;
            }
        }
        return count;
    }

    // ==================== HTTP + WebSocket 统一入口 ====================
    private void handleConnection(Socket socket) {
        try {
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }
            String[] parts = requestLine.split(" ");
            String rawPath = parts.length >= 2 ? parts[1] : "/";
            int qIdx = rawPath.indexOf('?');
            if (qIdx >= 0) rawPath = rawPath.substring(0, qIdx);

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(),
                            line.substring(colon + 1).trim());
                }
            }

            if ("websocket".equalsIgnoreCase(headers.get("upgrade")) && headers.containsKey("sec-websocket-key")) {
                handleWebSocket(socket, in, out, headers.get("sec-websocket-key"));
                return;
            }

            handleHttp(rawPath, out);
            socket.close();
        } catch (Exception ignored) {
            try { socket.close(); } catch (Exception ignored2) {}
        }
    }

    private void handleHttp(String rawPath, OutputStream out) throws IOException {
        String path;
        try {
            path = URLDecoder.decode(rawPath, "UTF-8");
        } catch (Exception e) {
            sendHttp(out, "400 Bad Request", "text/plain; charset=utf-8", "Bad Request".getBytes(StandardCharsets.UTF_8), "no-store");
            return;
        }

        if ("/".equals(path) || "/index.html".equals(path)) {
            byte[] html = readAsset("majiang-lan.html");
            if (html == null) {
                sendHttp(out, "404 Not Found", "text/plain; charset=utf-8", "majiang-lan.html not found".getBytes(StandardCharsets.UTF_8), "no-store");
                return;
            }
            sendHttp(out, "200 OK", "text/html; charset=utf-8", html, "no-store, no-cache, must-revalidate");
        } else if ("/api/host-info".equals(path)) {
            try {
                JSONObject info = new JSONObject();
                info.put("app", "tongcheng-majiang");
                info.put("protocolVersion", 2);
                info.put("hostName", LanDiscovery.getDeviceHostName());
                info.put("platform", "android");
                info.put("ip", LanDiscovery.getLocalIpv4());
                info.put("port", port);
                info.put("playerCount", getHumanPlayerCount());
                info.put("tableCount", tables.size());
                sendHttp(out, "200 OK", "application/json; charset=utf-8", info.toString().getBytes(StandardCharsets.UTF_8), "no-store");
            } catch (Exception e) {
                sendHttp(out, "500 Internal Server Error", "text/plain", "error".getBytes(StandardCharsets.UTF_8), "no-store");
            }
        } else if ("/favicon.ico".equals(path)) {
            sendHttp(out, "204 No Content", "image/x-icon", new byte[0], "public, max-age=86400");
        } else if (path.startsWith("/Images/") && !path.contains("..")) {
            byte[] img = readAsset(path.substring(1));
            if (img == null) {
                sendHttp(out, "404 Not Found", "text/plain", "Not Found".getBytes(StandardCharsets.UTF_8), "no-store");
                return;
            }
            String ct = path.toLowerCase().endsWith(".jpg") ? "image/jpeg" : "image/png";
            sendHttp(out, "200 OK", ct, img, "public, max-age=86400");
        } else {
            sendHttp(out, "404 Not Found", "text/plain", "Not Found".getBytes(StandardCharsets.UTF_8), "no-store");
        }
    }

    private void sendHttp(OutputStream out, String status, String contentType, byte[] body, String cacheControl) throws IOException {
        String header = "HTTP/1.1 " + status + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: " + cacheControl + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        if (body.length > 0) out.write(body);
        out.flush();
    }

    private byte[] readAsset(String assetPath) {
        try (InputStream is = appContext.getAssets().open(assetPath);
             ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    private String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int prev = -1, cur;
        while ((cur = in.read()) != -1) {
            if (cur == '\n') {
                byte[] bytes = bos.toByteArray();
                int len = (prev == '\r' && bytes.length > 0) ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, len, StandardCharsets.UTF_8);
            }
            bos.write(cur);
            prev = cur;
        }
        return bos.size() == 0 ? null : bos.toString("UTF-8");
    }

    // ==================== RFC 6455 WebSocket ====================
    private void handleWebSocket(Socket socket, InputStream in, OutputStream out, String wsKey) throws Exception {
        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        byte[] hash = sha1.digest((wsKey + WS_GUID).getBytes(StandardCharsets.UTF_8));
        String accept = Base64.encodeToString(hash, Base64.NO_WRAP);
        String handshake = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
        out.write(handshake.getBytes(StandardCharsets.UTF_8));
        out.flush();

        WsSession session = new WsSession(socket, out);
        allSessions.add(session);
        try {
            while (running && session.isOpen()) {
                int b1 = in.read();
                if (b1 == -1) break;
                int b2 = in.read();
                if (b2 == -1) break;
                int opcode = b1 & 0x0F;
                boolean masked = (b2 & 0x80) != 0;
                long payloadLen = b2 & 0x7F;
                if (payloadLen == 126) {
                    payloadLen = ((in.read() & 0xFF) << 8) | (in.read() & 0xFF);
                } else if (payloadLen == 127) {
                    payloadLen = 0;
                    for (int i = 0; i < 8; i++) payloadLen = (payloadLen << 8) | (in.read() & 0xFF);
                }
                if (payloadLen > 65536) break;
                byte[] maskKey = new byte[4];
                if (masked) readFully(in, maskKey, 0, 4);
                byte[] payload = new byte[(int) payloadLen];
                readFully(in, payload, 0, (int) payloadLen);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
                }
                if (opcode == 0x8) { // close
                    break;
                } else if (opcode == 0x9) { // ping
                    session.sendFrame(0xA, payload);
                } else if (opcode == 0x1) { // text
                    onWsMessage(session, new String(payload, StandardCharsets.UTF_8));
                }
            }
        } finally {
            allSessions.remove(session);
            onWsClose(session);
            session.close();
        }
    }

    private void readFully(InputStream in, byte[] buf, int off, int len) throws IOException {
        int total = 0;
        while (total < len) {
            int n = in.read(buf, off + total, len - total);
            if (n == -1) throw new IOException("EOF");
            total += n;
        }
    }

    private static class WsSession {
        final Socket socket;
        final OutputStream out;
        volatile boolean open = true;
        String playerId;
        String playerName;
        String reconnectToken;
        String currentTableId;

        WsSession(Socket socket, OutputStream out) {
            this.socket = socket;
            this.out = out;
        }

        boolean isOpen() {
            return open && !socket.isClosed();
        }

        synchronized void sendText(String text) {
            if (!isOpen()) return;
            try {
                sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
            } catch (IOException e) {
                close();
            }
        }

        synchronized void sendFrame(int opcode, byte[] data) throws IOException {
            if (!isOpen()) return;
            out.write(0x80 | (opcode & 0x0F));
            if (data.length < 126) {
                out.write(data.length);
            } else if (data.length <= 65535) {
                out.write(126);
                out.write((data.length >> 8) & 0xFF);
                out.write(data.length & 0xFF);
            } else {
                out.write(127);
                for (int i = 7; i >= 0; i--) out.write((data.length >> (8 * i)) & 0xFF);
            }
            out.write(data);
            out.flush();
        }

        void close() {
            open = false;
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    // ==================== 房间自动管理与消息分发 ====================
    private synchronized void ensureEmptyTable() {
        List<GameTable> openTables = new ArrayList<>();
        for (GameTable t : tables.values()) {
            if (!t.started && t.players.size() < 4) openTables.add(t);
        }
        if (openTables.isEmpty() && tables.size() < 20) {
            tableCounter++;
            String id = "table_" + tableCounter;
            tables.put(id, new GameTable(id, tableCounter));
        } else if (openTables.size() > 1) {
            Collections.sort(openTables, (a, b) -> {
                if (b.players.size() != a.players.size()) return b.players.size() - a.players.size();
                return a.tableNumber - b.tableNumber;
            });
            for (int i = 1; i < openTables.size(); i++) {
                if (openTables.get(i).players.isEmpty()) {
                    tables.remove(openTables.get(i).id);
                }
            }
        }
    }

    private void sendTableList(WsSession session) {
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "tableList");
            msg.put("tables", buildTableListJson());
            session.sendText(msg.toString());
        } catch (Exception ignored) {}
    }

    private void broadcastTableList() {
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "tableList");
            msg.put("tables", buildTableListJson());
            String text = msg.toString();
            for (WsSession s : allSessions) s.sendText(text);
        } catch (Exception ignored) {}
    }

    private JSONArray buildTableListJson() {
        List<GameTable> list = new ArrayList<>(tables.values());
        Collections.sort(list, Comparator.comparingInt(a -> a.tableNumber));
        JSONArray arr = new JSONArray();
        for (GameTable t : list) arr.put(t.getTableInfo());
        return arr;
    }

    private synchronized void onWsMessage(WsSession s, String raw) {
        try {
            JSONObject msg = new JSONObject(raw);
            String type = msg.optString("type", "");
            switch (type) {
                case "ping": {
                    JSONObject pong = new JSONObject();
                    pong.put("type", "pong");
                    pong.put("ts", System.currentTimeMillis());
                    s.sendText(pong.toString());
                    break;
                }
                case "login": {
                    String rawName = msg.optString("name", "玩家").trim();
                    if (rawName.isEmpty()) rawName = "玩家";
                    if (rawName.length() > 20) rawName = rawName.substring(0, 20);
                    String clientToken = msg.optString("reconnectToken", "");

                    boolean reconnected = false;
                    if (!clientToken.isEmpty()) {
                        for (GameTable t : tables.values()) {
                            for (Player p : t.players.values()) {
                                if (!p.isAI && p.session == null && clientToken.equals(p.reconnectToken)) {
                                    p.session = s;
                                    s.playerId = p.id;
                                    s.playerName = p.name;
                                    s.reconnectToken = p.reconnectToken;
                                    s.currentTableId = t.id;
                                    reconnected = true;
                                    sendLoginSuccess(s);
                                    t.sendPlayerList(s);
                                    if (t.started) t.sendGameStateToPlayer(p.id);
                                    if ("dice".equals(t.roundPhase)) t.sendDiceStateToPlayer(s);
                                    break;
                                }
                            }
                            if (reconnected) break;
                        }
                    }
                    if (!reconnected) {
                        s.playerId = "player_" + System.currentTimeMillis() + "_" + UUID.randomUUID().toString().substring(0, 6);
                        s.playerName = rawName;
                        s.reconnectToken = UUID.randomUUID().toString().replace("-", "");
                        sendLoginSuccess(s);
                        sendTableList(s);
                    }
                    break;
                }
                case "getTableList":
                    sendTableList(s);
                    break;
                case "createTable":
                    sendError(s, "暂不支持手动建房，当前桌满后将自动开启新房");
                    break;
                case "joinTable": {
                    if (s.playerId == null) { sendError(s, "请先登录"); break; }
                    if (s.currentTableId != null && tables.containsKey(s.currentTableId)) { sendError(s, "您已在牌桌中"); break; }
                    GameTable t = tables.get(msg.optString("tableId", ""));
                    int seatNum = msg.optInt("seatNum", -1);
                    if (t != null && t.addHumanPlayer(s, seatNum)) {
                        s.currentTableId = t.id;
                        t.broadcastPlayerList();
                        ensureEmptyTable();
                        broadcastTableList();
                    } else {
                        sendError(s, "无法加入牌桌（已满或已开局）");
                    }
                    break;
                }
                case "leaveTable": {
                    if (s.currentTableId != null && s.playerId != null) {
                        GameTable t = tables.get(s.currentTableId);
                        String tid = s.currentTableId;
                        s.currentTableId = null;
                        if (t != null) t.handleLeave(s.playerId, tid);
                        broadcastTableList();
                    }
                    break;
                }
                case "ready": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.setReady(s.playerId, msg.optBoolean("ready", true));
                    break;
                }
                case "addAI": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null && !t.started) {
                        if (!s.playerId.equals(t.hostId)) { sendError(s, "只有房主可以添加AI"); break; }
                        if (t.players.size() >= 4) { sendError(s, "当前牌桌已满4人"); break; }
                        t.addAIPlayer();
                        t.broadcastPlayerList();
                        ensureEmptyTable();
                        broadcastTableList();
                        t.checkStart();
                    }
                    break;
                }
                case "removeAI": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null && !t.started) {
                        if (!s.playerId.equals(t.hostId)) { sendError(s, "只有房主可以移除AI"); break; }
                        if (t.removeOneAI()) {
                            t.broadcastPlayerList();
                            ensureEmptyTable();
                            broadcastTableList();
                        }
                    }
                    break;
                }
                case "diceRoll": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.handleDiceRoll(s.playerId);
                    break;
                }
                case "draw": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.handleHumanDraw(s.playerId);
                    break;
                }
                case "play": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.handleHumanPlay(s.playerId, msg.optString("cardId", ""));
                    break;
                }
                case "changeFa": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.handleHumanChangeFa(s.playerId);
                    break;
                }
                case "gang": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null) t.handleHumanGang(s.playerId, msg.optString("cardId", ""));
                    break;
                }
                case "hu": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    if (t != null && !t.checkAndHu(s.playerId)) sendError(s, "当前不能胡牌");
                    break;
                }
                case "chat": {
                    GameTable t = s.currentTableId != null ? tables.get(s.currentTableId) : null;
                    String text = msg.optString("text", "").trim();
                    if (t != null && !text.isEmpty()) {
                        if (text.length() > 200) text = text.substring(0, 200);
                        t.broadcastMessage(s.playerName + ": " + text);
                    }
                    break;
                }
            }
        } catch (Exception ignored) {}
    }

    private synchronized void onWsClose(WsSession s) {
        if (s.currentTableId != null && s.playerId != null) {
            GameTable t = tables.get(s.currentTableId);
            if (t != null) {
                Player p = t.players.get(s.playerId);
                if (p != null && p.session == s) {
                    p.session = null;
                    p.ready = false;
                }
                if (!t.started) {
                    String pid = s.playerId;
                    String tid = s.currentTableId;
                    scheduler.schedule(() -> {
                        synchronized (MahjongServer.this) {
                            GameTable cur = tables.get(tid);
                            if (cur != null && !cur.started) {
                                Player dp = cur.players.get(pid);
                                if (dp != null && dp.session == null) {
                                    cur.players.remove(pid);
                                    if (cur.isAllHumansDisconnected()) tables.remove(tid);
                                    else cur.broadcastPlayerList();
                                    ensureEmptyTable();
                                    broadcastTableList();
                                }
                            }
                        }
                    }, 5, TimeUnit.SECONDS);
                } else {
                    if ("playing".equals(t.roundPhase) || "dice".equals(t.roundPhase)) {
                        scheduler.schedule(() -> {
                            synchronized (MahjongServer.this) { t.checkAITurn(); }
                        }, 1, TimeUnit.SECONDS);
                    }
                    t.broadcastPlayerList();
                    broadcastTableList();
                }
            }
        }
    }

    private void sendLoginSuccess(WsSession s) throws Exception {
        JSONObject res = new JSONObject();
        res.put("type", "loginSuccess");
        res.put("playerId", s.playerId);
        res.put("playerName", s.playerName);
        res.put("reconnectToken", s.reconnectToken);
        s.sendText(res.toString());
    }

    private void sendError(WsSession s, String message) {
        try {
            JSONObject err = new JSONObject();
            err.put("type", "error");
            err.put("message", message);
            s.sendText(err.toString());
        } catch (Exception ignored) {}
    }

    // ==================== 牌桌与完整对局状态机 ====================
    private static class Player {
        WsSession session;
        String id;
        String name;
        int seatNum;
        boolean ready;
        boolean isAI;
        String reconnectToken;
    }

    private class GameTable {
        final String id;
        final int tableNumber;
        final Map<String, Player> players = new LinkedHashMap<>();
        String hostId = null;
        final Map<String, Integer> totalScores = new HashMap<>();
        final Set<String> roundReady = new HashSet<>();

        boolean started = false;
        String roundPhase = "waiting"; // waiting / dice / playing / ended
        int currentRound = 0;
        String lastWinner = null;
        int dealer = 0;
        int dealerSeat = 1;
        int currentPlayer = 0;
        boolean pendingGangDraw = false;

        List<MahjongHuEngine.Card> deck = new ArrayList<>();
        Map<String, List<MahjongHuEngine.Card>> hands = new HashMap<>();
        Map<String, List<MahjongHuEngine.Card>> discarded = new HashMap<>();
        Map<String, List<MahjongHuEngine.Card>> showedFa = new HashMap<>();
        Map<String, List<List<MahjongHuEngine.Card>>> showedGang = new HashMap<>();

        MahjongHuEngine.Card shownCard = null;
        MahjongHuEngine.Card wildCard = null;
        int shownDirection = 1;
        int shownPile = 1;
        boolean shownCardSkipped = false;
        int forwardDrawnCount = 0;
        int reverseDrawnCount = 0;
        int rollPhase = 0;
        String currentRoller = null;
        int[] firstDice = null;
        int[] secondDice = null;

        GameTable(String id, int tableNumber) {
            this.id = id;
            this.tableNumber = tableNumber;
        }

        boolean addHumanPlayer(WsSession s, int seatNum) {
            if (started || players.size() >= 4) return false;
            int seat = seatNum;
            if (seat < 1 || seat > 4 || isSeatOccupied(seat)) {
                seat = findFreeSeat();
                if (seat == -1) return false;
            }
            Player p = new Player();
            p.session = s;
            p.id = s.playerId;
            p.name = s.playerName;
            p.seatNum = seat;
            p.isAI = false;
            p.reconnectToken = s.reconnectToken;
            players.put(p.id, p);
            if (hostId == null || !players.containsKey(hostId)) hostId = p.id;
            return true;
        }

        boolean removeOneAI() {
            if (started) return false;
            String lastAi = null;
            for (Player p : players.values()) if (p.isAI) lastAi = p.id;
            if (lastAi == null) return false;
            players.remove(lastAi);
            roundReady.remove(lastAi);
            return true;
        }

        boolean isSeatOccupied(int seat) {
            for (Player p : players.values()) if (p.seatNum == seat) return true;
            return false;
        }

        int findFreeSeat() {
            for (int i = 1; i <= 4; i++) if (!isSeatOccupied(i)) return i;
            return -1;
        }

        void addAIPlayer() {
            int seat = findFreeSeat();
            if (seat == -1) return;
            String[] names = {"", "小东", "小南", "小西", "小北"};
            Player ai = new Player();
            ai.id = "ai_" + System.currentTimeMillis() + "_" + seat + "_" + random.nextInt(999);
            ai.name = names[seat];
            ai.seatNum = seat;
            ai.ready = true;
            ai.isAI = true;
            players.put(ai.id, ai);
        }

        boolean isAllHumansDisconnected() {
            for (Player p : players.values()) {
                if (!p.isAI && p.session != null && p.session.isOpen()) return false;
            }
            return true;
        }

        void handleLeave(String pid, String tid) {
            if (!started) {
                players.remove(pid);
                if (pid.equals(hostId)) {
                    hostId = null;
                    for (Player p : players.values()) if (!p.isAI) { hostId = p.id; break; }
                }
                if (players.isEmpty()) tables.remove(tid);
                else broadcastPlayerList();
                ensureEmptyTable();
            } else {
                Player p = players.get(pid);
                if (p != null) { p.session = null; p.ready = false; }
                broadcastPlayerList();
                checkAITurn();
            }
        }

        List<String> sortedPlayerIds() {
            List<Player> list = new ArrayList<>(players.values());
            Collections.sort(list, Comparator.comparingInt(a -> a.seatNum));
            List<String> ids = new ArrayList<>();
            for (Player p : list) ids.add(p.id);
            return ids;
        }

        String currentPlayerId() {
            List<String> ids = sortedPlayerIds();
            if (ids.isEmpty()) return null;
            return ids.get(currentPlayer % ids.size());
        }

        void setReady(String pid, boolean ready) {
            if (!"waiting".equals(roundPhase) && !"ended".equals(roundPhase)) return;
            Player p = players.get(pid);
            if (p == null) return;
            p.ready = ready;
            if ("ended".equals(roundPhase)) {
                if (ready) roundReady.add(pid); else roundReady.remove(pid);
            }
            broadcastPlayerList();
            checkStart();
        }

        void checkStart() {
            boolean allReady = players.size() == 4;
            for (Player p : players.values()) if (!p.ready) allReady = false;

            if (("waiting".equals(roundPhase) || !started) && allReady) {
                startDicePhase();
                ensureEmptyTable();
                broadcastTableList();
            } else if ("ended".equals(roundPhase) && allReady) {
                startDicePhase();
            }
        }

        void startDicePhase() {
            started = true;
            currentRound++;
            roundPhase = "dice";
            pendingGangDraw = false;
            List<String> ids = sortedPlayerIds();
            if (currentRound == 1 || lastWinner == null || !ids.contains(lastWinner)) {
                dealer = 0;
                dealerSeat = players.get(ids.get(0)).seatNum;
            } else {
                dealer = ids.indexOf(lastWinner);
                dealerSeat = players.get(lastWinner).seatNum;
            }
            rollPhase = 1;
            firstDice = null;
            secondDice = null;
            shownCard = null;
            wildCard = null;
            currentRoller = ids.get(dealer);
            broadcastDiceState();
            checkAITurn();
        }

        void handleDiceRoll(String pid) {
            if (!"dice".equals(roundPhase) || !pid.equals(currentRoller)) return;
            int d1 = random.nextInt(6) + 1;
            int d2 = random.nextInt(6) + 1;
            Player p = players.get(pid);
            if (rollPhase == 1) {
                firstDice = new int[]{d1, d2};
                rollPhase = 2;
                List<String> ids = sortedPlayerIds();
                int idx = ids.indexOf(pid);
                int nextIdx = (idx + d1 + d2 - 1) % 4;
                currentRoller = ids.get(nextIdx);
                broadcastMessage("🎲 " + p.name + " 掷出 " + d1 + "+" + d2 + "=" + (d1 + d2) + " 点");
                broadcastDiceState();
                scheduler.schedule(() -> { synchronized (MahjongServer.this) { checkAITurn(); } }, 500, TimeUnit.MILLISECONDS);
            } else if (rollPhase == 2) {
                secondDice = new int[]{d1, d2};
                rollPhase = 3;
                broadcastMessage("🎲 " + p.name + " 掷出 " + d1 + "+" + d2 + "=" + (d1 + d2) + " 点");
                deck = MahjongHuEngine.createDeck();
                Collections.shuffle(deck, random);
                shownCard = deck.remove(deck.size() - 1);
                wildCard = MahjongHuEngine.determineWildFromShown(shownCard);
                shownDirection = ((firstDice[0] + firstDice[1] - 1) % 4) + 1;
                shownPile = Math.max(1, Math.min(17, d1 + d2));
                shownCardSkipped = false;
                forwardDrawnCount = 0;
                reverseDrawnCount = 0;
                broadcastDiceState();
                scheduler.schedule(() -> { synchronized (MahjongServer.this) { dealAndStart(); } }, 600, TimeUnit.MILLISECONDS);
            }
        }

        void dealAndStart() {
            broadcastSimple("dealStart");
            List<String> ids = sortedPlayerIds();
            hands.clear();
            discarded.clear();
            showedFa.clear();
            showedGang.clear();
            for (String pid : ids) {
                hands.put(pid, new ArrayList<>());
                discarded.put(pid, new ArrayList<>());
                showedFa.put(pid, new ArrayList<>());
                showedGang.put(pid, new ArrayList<>());
            }
            for (int r = 0; r < 13; r++) {
                for (int i = 0; i < 4; i++) {
                    String pid = ids.get((dealer + i) % 4);
                    if (!deck.isEmpty()) { hands.get(pid).add(deck.remove(0)); forwardDrawnCount++; }
                }
            }
            if (!deck.isEmpty()) { hands.get(ids.get(dealer)).add(deck.remove(0)); forwardDrawnCount++; }
            roundPhase = "playing";
            currentPlayer = dealer;
            broadcastGameState();
            checkAITurn();
        }

        boolean isExchangeCard(MahjongHuEngine.Card card) {
            if (wildCard == null) return false;
            boolean wildIsFa = "arrow".equals(wildCard.type) && "发".equals(wildCard.rank);
            return "arrow".equals(card.type) && (wildIsFa ? "中".equals(card.rank) : "发".equals(card.rank));
        }

        boolean hasExchangeCard(String pid) {
            for (MahjongHuEngine.Card c : hands.getOrDefault(pid, Collections.emptyList())) {
                if (isExchangeCard(c)) return true;
            }
            return false;
        }

        List<String> getGangableKeys(String pid) {
            Map<String, Integer> cnt = new HashMap<>();
            for (MahjongHuEngine.Card c : hands.getOrDefault(pid, Collections.emptyList())) {
                if (MahjongHuEngine.isWild(c, wildCard)) continue;
                if (MahjongHuEngine.isZhong(c) && wildCard != null && "arrow".equals(wildCard.type)
                        && ("中".equals(wildCard.rank) || "发".equals(wildCard.rank))) continue;
                cnt.put(c.key(), cnt.getOrDefault(c.key(), 0) + 1);
            }
            List<String> res = new ArrayList<>();
            for (Map.Entry<String, Integer> e : cnt.entrySet()) {
                if (e.getValue() == 4) res.add(e.getKey());
            }
            return res;
        }

        void handleHumanDraw(String pid) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId())) return;
            List<MahjongHuEngine.Card> hand = hands.get(pid);
            int gangCount = showedGang.get(pid).size();
            if (hand.size() != 13 - gangCount * 3) return;
            MahjongHuEngine.Card c = pendingGangDraw ? drawReverse(pid) : drawForward(pid);
            if (c == null) { triggerDrawRound(); return; }
            broadcastGameState();
        }

        MahjongHuEngine.Card drawForward(String pid) {
            if (deck.isEmpty()) return null;
            MahjongHuEngine.Card c = deck.remove(0);
            forwardDrawnCount++;
            hands.get(pid).add(c);
            return c;
        }

        MahjongHuEngine.Card drawReverse(String pid) {
            pendingGangDraw = false;
            if (deck.isEmpty()) return null;
            MahjongHuEngine.Card c = deck.remove(deck.size() - 1);
            reverseDrawnCount++;
            hands.get(pid).add(c);
            return c;
        }

        JSONObject buildWallStateJson() {
            JSONObject ws = new JSONObject();
            try {
                int remaining = deck.size();
                int perSide = remaining / 4;
                int extra = remaining % 4;
                for (int d = 1; d <= 4; d++) {
                    int cardsInDir = perSide + (d <= extra ? 1 : 0);
                    int piles = (cardsInDir + 1) / 2;
                    JSONObject dirObj = new JSONObject();
                    dirObj.put("start", piles > 0 ? 1 : 0);
                    dirObj.put("count", Math.min(17, piles));
                    ws.put(String.valueOf(d), dirObj);
                }
            } catch (Exception ignored) {}
            return ws;
        }

        void handleHumanPlay(String pid, String cardId) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId()) || pendingGangDraw) return;
            List<MahjongHuEngine.Card> hand = hands.get(pid);
            int gangCount = showedGang.get(pid).size();
            if (hand.size() != 14 - gangCount * 3) return;
            int idx = -1;
            for (int i = 0; i < hand.size(); i++) {
                if (hand.get(i).id.equals(cardId)) { idx = i; break; }
            }
            if (idx == -1) return;
            MahjongHuEngine.Card card = hand.get(idx);
            if (isExchangeCard(card)) {
                handleHumanChangeFa(pid);
                return;
            }
            if (MahjongHuEngine.isWild(card, wildCard)) return;
            hand.remove(idx);
            discarded.get(pid).add(card);
            currentPlayer = (currentPlayer + 1) % 4;
            broadcastGameState();
            checkAITurn();
        }

        void handleHumanChangeFa(String pid) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId()) || pendingGangDraw) return;
            List<MahjongHuEngine.Card> hand = hands.get(pid);
            int idx = -1;
            for (int i = 0; i < hand.size(); i++) {
                if (isExchangeCard(hand.get(i))) { idx = i; break; }
            }
            if (idx == -1) return;
            MahjongHuEngine.Card fa = hand.remove(idx);
            showedFa.get(pid).add(fa);
            MahjongHuEngine.Card drawn = drawReverse(pid);
            broadcastMessage(players.get(pid).name + " 换了一张\"" + fa.rank + "\"");
            if (drawn == null) { triggerDrawRound(); return; }
            broadcastGameState();
        }

        void handleHumanGang(String pid, String cardId) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId()) || pendingGangDraw) return;
            List<MahjongHuEngine.Card> hand = hands.get(pid);
            int gangCount = showedGang.get(pid).size();
            if (hand.size() != 14 - gangCount * 3) return;
            MahjongHuEngine.Card target = null;
            for (MahjongHuEngine.Card c : hand) if (c.id.equals(cardId)) { target = c; break; }
            if (target == null || !getGangableKeys(pid).contains(target.key())) return;
            List<MahjongHuEngine.Card> gangCards = new ArrayList<>();
            List<MahjongHuEngine.Card> remain = new ArrayList<>();
            for (MahjongHuEngine.Card c : hand) {
                if (c.key().equals(target.key())) gangCards.add(c); else remain.add(c);
            }
            if (gangCards.size() != 4) return;
            hands.put(pid, remain);
            showedGang.get(pid).add(gangCards);
            pendingGangDraw = true;
            broadcastMessage(players.get(pid).name + " 暗杠！");
            broadcastGameState();
        }

        boolean checkAndHu(String pid) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId())) return false;
            if (!MahjongHuEngine.canHu(hands.get(pid), wildCard, showedGang.get(pid))) return false;
            int base = MahjongHuEngine.calculateScore(showedFa.get(pid).size(), showedGang.get(pid).size());
            int total = base * 3;
            totalScores.put(pid, totalScores.getOrDefault(pid, 0) + total);
            for (String op : players.keySet()) {
                if (!op.equals(pid)) totalScores.put(op, totalScores.getOrDefault(op, 0) - base);
            }
            roundPhase = "ended";
            lastWinner = pid;
            roundReady.clear();
            for (Player p : players.values()) p.ready = p.isAI;
            broadcastRoundEnd(pid, players.get(pid).name, total);
            broadcastGameState();
            return true;
        }

        void triggerDrawRound() {
            broadcastMessage("牌堆已空，流局！");
            roundPhase = "ended";
            roundReady.clear();
            for (Player p : players.values()) p.ready = p.isAI;
            broadcastRoundEnd(null, "无人", 0);
            broadcastGameState();
        }

        void checkAITurn() {
            if ("dice".equals(roundPhase) && currentRoller != null) {
                Player r = players.get(currentRoller);
                if (r != null && (r.isAI || r.session == null || !r.session.isOpen())) {
                    String rid = currentRoller;
                    scheduler.schedule(() -> { synchronized (MahjongServer.this) { handleDiceRoll(rid); } }, 500, TimeUnit.MILLISECONDS);
                }
                return;
            }
            if ("playing".equals(roundPhase)) {
                String pid = currentPlayerId();
                Player p = players.get(pid);
                if (p == null || (!p.isAI && p.session != null && p.session.isOpen())) return;
                scheduler.schedule(() -> { synchronized (MahjongServer.this) { runAITurn(pid); } }, 700, TimeUnit.MILLISECONDS);
            }
        }

        void runAITurn(String pid) {
            if (!"playing".equals(roundPhase) || !pid.equals(currentPlayerId())) return;
            List<MahjongHuEngine.Card> hand = hands.get(pid);
            int gangCount = showedGang.get(pid).size();
            if (hand.size() < 14 - gangCount * 3) {
                MahjongHuEngine.Card c = pendingGangDraw ? drawReverse(pid) : drawForward(pid);
                if (c == null) { triggerDrawRound(); return; }
                broadcastGameState();
            }
            if (checkAndHu(pid)) return;
            if (hasExchangeCard(pid)) {
                handleHumanChangeFa(pid);
                if ("playing".equals(roundPhase)) {
                    scheduler.schedule(() -> { synchronized (MahjongServer.this) { runAITurn(pid); } }, 400, TimeUnit.MILLISECONDS);
                }
                return;
            }
            MahjongHuEngine.Card pick = null;
            for (MahjongHuEngine.Card c : hands.get(pid)) {
                if (!MahjongHuEngine.isWild(c, wildCard) && !isExchangeCard(c)) {
                    pick = c;
                    if ("wind".equals(c.type)) break;
                }
            }
            if (pick != null) {
                handleHumanPlay(pid, pick.id);
            } else {
                currentPlayer = (currentPlayer + 1) % 4;
                broadcastGameState();
                checkAITurn();
            }
        }

        // ==================== JSON 序列化与广播 ====================
        JSONObject getTableInfo() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("id", id);
                obj.put("tableNumber", tableNumber);
                obj.put("playerCount", players.size());
                obj.put("maxPlayers", 4);
                obj.put("started", started);
                obj.put("deckCount", deck.size());
                JSONArray pArr = new JSONArray();
                for (Player p : players.values()) {
                    JSONObject po = new JSONObject();
                    po.put("id", p.id);
                    po.put("name", p.name);
                    po.put("seatNum", p.seatNum);
                    po.put("ready", p.ready);
                    pArr.put(po);
                }
                obj.put("players", pArr);
            } catch (Exception ignored) {}
            return obj;
        }

        void broadcastPlayerList() {
            for (Player p : players.values()) {
                if (p.session != null && p.session.isOpen()) sendPlayerList(p.session);
            }
        }

        void sendPlayerList(WsSession s) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "playerList");
                msg.put("hostId", hostId != null ? hostId : JSONObject.NULL);
                msg.put("tableNumber", tableNumber);
                msg.put("started", started);
                msg.put("roundPhase", roundPhase);
                JSONArray arr = new JSONArray();
                for (Player p : players.values()) {
                    JSONObject po = new JSONObject();
                    po.put("id", p.id);
                    po.put("name", p.name);
                    po.put("seatNum", p.seatNum);
                    po.put("ready", p.ready);
                    po.put("isAI", p.isAI);
                    po.put("totalScore", totalScores.getOrDefault(p.id, 0));
                    arr.put(po);
                }
                msg.put("players", arr);
                s.sendText(msg.toString());
            } catch (Exception ignored) {}
        }

        void broadcastDiceState() {
            for (Player p : players.values()) {
                if (p.session != null && p.session.isOpen()) sendDiceStateToPlayer(p.session);
            }
        }

        void sendDiceStateToPlayer(WsSession s) {
            try {
                JSONObject data = new JSONObject();
                if (firstDice != null) {
                    JSONObject f = new JSONObject();
                    f.put("values", new JSONArray(firstDice));
                    data.put("firstRoll", f);
                }
                if (secondDice != null) {
                    JSONObject sec = new JSONObject();
                    sec.put("values", new JSONArray(secondDice));
                    data.put("secondRoll", sec);
                }
                data.put("currentRoller", currentRoller);
                data.put("rollPhase", rollPhase);
                data.put("roundPhase", roundPhase);
                if (shownCard != null) data.put("shownCard", shownCard.toJson());
                if (wildCard != null) data.put("wildCard", wildCard.toJson());
                if (rollPhase == 3) {
                    JSONObject drawInfo = new JSONObject();
                    drawInfo.put("shownDirection", shownDirection);
                    drawInfo.put("shownPile", shownPile);
                    data.put("drawInfo", drawInfo);
                }
                JSONObject msg = new JSONObject();
                msg.put("type", "diceState");
                msg.put("data", data);
                s.sendText(msg.toString());
            } catch (Exception ignored) {}
        }

        void broadcastGameState() {
            for (Player p : players.values()) {
                if (p.session != null && p.session.isOpen()) sendGameStateToPlayer(p.id);
            }
        }

        void sendGameStateToPlayer(String pid) {
            Player target = players.get(pid);
            if (target == null || target.session == null || !target.session.isOpen()) return;
            try {
                List<String> ids = sortedPlayerIds();
                int myIndex = ids.indexOf(pid);
                boolean isEnded = "ended".equals(roundPhase);
                String curPid = currentPlayerId();

                JSONObject playerInfo = new JSONObject();
                for (int i = 0; i < ids.size(); i++) {
                    String idKey = ids.get(i);
                    Player p = players.get(idKey);
                    boolean isSelf = idKey.equals(pid);
                    JSONObject pi = new JSONObject();
                    pi.put("name", p.name);
                    pi.put("seatNum", p.seatNum);
                    pi.put("handCount", hands.getOrDefault(idKey, Collections.emptyList()).size());

                    JSONObject sc = new JSONObject();
                    sc.put("fa", MahjongHuEngine.cardsToJsonArray(showedFa.get(idKey)));
                    JSONArray gArr = new JSONArray();
                    for (List<MahjongHuEngine.Card> g : showedGang.getOrDefault(idKey, Collections.emptyList())) {
                        if (isSelf || isEnded) {
                            gArr.put(MahjongHuEngine.cardsToJsonArray(g));
                        } else {
                            JSONArray masked = new JSONArray();
                            for (int k = 0; k < g.size(); k++) masked.put(new JSONObject().put("hidden", true));
                            gArr.put(masked);
                        }
                    }
                    sc.put("gang", gArr);
                    pi.put("showedCards", sc);

                    List<MahjongHuEngine.Card> disc = discarded.getOrDefault(idKey, Collections.emptyList());
                    if (isSelf || isEnded) {
                        pi.put("discardedCards", MahjongHuEngine.cardsToJsonArray(disc));
                    } else {
                        JSONArray masked = new JSONArray();
                        for (int k = 0; k < disc.size(); k++) masked.put(new JSONObject().put("hidden", true));
                        pi.put("discardedCards", masked);
                    }
                    pi.put("discardedCount", disc.size());
                    if (isEnded) pi.put("hand", MahjongHuEngine.cardsToJsonArray(hands.get(idKey)));
                    playerInfo.put(idKey, pi);
                }

                List<MahjongHuEngine.Card> myHand = hands.getOrDefault(pid, Collections.emptyList());
                int myGangCnt = showedGang.getOrDefault(pid, Collections.emptyList()).size();
                boolean isMyTurn = pid.equals(curPid) && "playing".equals(roundPhase);

                JSONObject data = new JSONObject();
                data.put("started", started);
                data.put("currentPlayer", currentPlayer);
                data.put("currentPlayerSeat", players.get(curPid).seatNum);
                data.put("dealer", dealer);
                data.put("dealerSeat", dealerSeat);
                data.put("myIndex", myIndex);
                data.put("mySeatNum", target.seatNum);
                data.put("myHand", MahjongHuEngine.cardsToJsonArray(myHand));
                if (wildCard != null) data.put("wildCard", wildCard.toJson());
                if (shownCard != null) data.put("shownCard", shownCard.toJson());
                data.put("shownCardSkipped", shownCardSkipped);
                JSONObject drawInfo = new JSONObject();
                drawInfo.put("shownDirection", shownDirection);
                drawInfo.put("shownPile", shownPile);
                data.put("drawInfo", drawInfo);
                data.put("wallState", buildWallStateJson());
                data.put("deckCount", deck.size());
                data.put("playerInfo", playerInfo);
                data.put("roundPhase", roundPhase);
                data.put("currentRound", currentRound);
                data.put("canChangeFa", isMyTurn && hasExchangeCard(pid));
                data.put("canGang", isMyTurn && !getGangableKeys(pid).isEmpty());
                data.put("canHu", isMyTurn && MahjongHuEngine.canHu(myHand, wildCard, showedGang.get(pid)));
                data.put("pendingGangDraw", isMyTurn && pendingGangDraw);
                data.put("canDraw", isMyTurn && (pendingGangDraw || myHand.size() == 13 - myGangCnt * 3));

                JSONObject msg = new JSONObject();
                msg.put("type", "gameState");
                msg.put("data", data);
                target.session.sendText(msg.toString());
            } catch (Exception ignored) {}
        }

        void broadcastRoundEnd(String winnerId, String winnerName, int score) {
            try {
                JSONObject scores = new JSONObject();
                for (String pid : players.keySet()) scores.put(pid, totalScores.getOrDefault(pid, 0));

                JSONArray allHands = new JSONArray();
                for (String pid : sortedPlayerIds()) {
                    Player p = players.get(pid);
                    JSONObject ph = new JSONObject();
                    ph.put("id", pid);
                    ph.put("name", p.name);
                    ph.put("seatNum", p.seatNum);
                    ph.put("isWinner", pid.equals(winnerId));
                    ph.put("hand", MahjongHuEngine.cardsToJsonArray(hands.get(pid)));
                    JSONObject sc = new JSONObject();
                    sc.put("fa", MahjongHuEngine.cardsToJsonArray(showedFa.get(pid)));
                    JSONArray gArr = new JSONArray();
                    for (List<MahjongHuEngine.Card> g : showedGang.getOrDefault(pid, Collections.emptyList())) {
                        gArr.put(MahjongHuEngine.cardsToJsonArray(g));
                    }
                    sc.put("gang", gArr);
                    ph.put("showedCards", sc);
                    allHands.put(ph);
                }

                JSONObject data = new JSONObject();
                data.put("winner", winnerId != null ? winnerId : JSONObject.NULL);
                data.put("winnerName", winnerName);
                data.put("score", score);
                data.put("isDraw", winnerId == null);
                data.put("totalScores", scores);
                data.put("allHands", allHands);

                JSONObject msg = new JSONObject();
                msg.put("type", "roundEnd");
                msg.put("data", data);
                String text = msg.toString();
                for (Player p : players.values()) {
                    if (p.session != null && p.session.isOpen()) p.session.sendText(text);
                }
            } catch (Exception ignored) {}
        }

        void broadcastMessage(String text) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "message");
                msg.put("text", text);
                String s = msg.toString();
                for (Player p : players.values()) {
                    if (p.session != null && p.session.isOpen()) p.session.sendText(s);
                }
            } catch (Exception ignored) {}
        }

        void broadcastSimple(String type) {
            try {
                String s = new JSONObject().put("type", type).toString();
                for (Player p : players.values()) {
                    if (p.session != null && p.session.isOpen()) p.session.sendText(s);
                }
            } catch (Exception ignored) {}
        }
    }
}
