package com.example.mahjong;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.Build;
import org.json.JSONObject;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 跨平台局域网主机发现（UDP 41234）
 * 与 PC (Node.js) 和 鸿蒙 (ArkTS) 共用同一套协议：
 * - 扫描请求: {"type":"DISCOVER_MAHJONG_HOST"}
 * - 主机响应: {"type":"MAHJONG_HOST_INFO","app":"tongcheng-majiang","protocolVersion":2,"hostName":...,"platform":"android"|"harmonyos"|"pc","ip":...,"port":8081,"playerCount":0,"tableCount":1}
 */
public class LanDiscovery {
    public static final int DISCOVERY_PORT = 41234;
    public static final String DISCOVER_PAYLOAD = "{\"type\":\"DISCOVER_MAHJONG_HOST\"}";

    public static class HostInfo {
        public String hostName;
        public String platform;
        public String ip;
        public int port;
        public int playerCount;
        public int tableCount;
        public long lastSeen;

        public String getPlatformLabel() {
            if ("pc".equalsIgnoreCase(platform)) return "电脑主机";
            if ("harmonyos".equalsIgnoreCase(platform)) return "鸿蒙主机";
            if ("android".equalsIgnoreCase(platform)) return "安卓主机";
            return "局域网主机";
        }

        public String getUrl() {
            return "http://" + ip + ":" + port;
        }
    }

    public interface ScanCallback {
        void onHostsUpdated(List<HostInfo> hosts);
    }

    public interface HostStatsProvider {
        int getPlayerCount();
        int getTableCount();
    }

    private volatile boolean beaconRunning = false;
    private DatagramSocket beaconSocket;
    private Thread beaconListenThread;
    private Thread beaconBroadcastThread;

    public static String getLocalIpv4() {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                if (!iface.isUp() || iface.isLoopback()) continue;
                String name = iface.getName().toLowerCase();
                if (name.contains("rmnet") || name.contains("dummy") || name.contains("tun")) continue;
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {}
        return "127.0.0.1";
    }

    public static String getDeviceHostName() {
        String model = Build.MODEL != null ? Build.MODEL : "Android";
        return model + " (安卓主机)";
    }

    /** 启动主机信标（响应扫描 + 每3秒广播存活） */
    public void startHostBeacon(final int gamePort, final HostStatsProvider statsProvider) {
        stopHostBeacon();
        beaconRunning = true;
        beaconListenThread = new Thread(() -> {
            try {
                beaconSocket = new DatagramSocket(null);
                beaconSocket.setReuseAddress(true);
                beaconSocket.setBroadcast(true);
                beaconSocket.bind(new InetSocketAddress(DISCOVERY_PORT));

                byte[] buf = new byte[1024];
                while (beaconRunning) {
                    DatagramPacket packet = new DatagramPacket(buf, buf.length);
                    beaconSocket.receive(packet);
                    String text = new String(packet.getData(), 0, packet.getLength(), StandardCharsets.UTF_8);
                    if (text.contains("DISCOVER_MAHJONG_HOST")) {
                        byte[] reply = buildHostJson(gamePort, statsProvider).getBytes(StandardCharsets.UTF_8);
                        DatagramPacket resp = new DatagramPacket(reply, reply.length, packet.getAddress(), packet.getPort());
                        beaconSocket.send(resp);
                    }
                }
            } catch (Exception ignored) {
            }
        }, "Mahjong-UDP-Beacon");
        beaconListenThread.setDaemon(true);
        beaconListenThread.start();

        beaconBroadcastThread = new Thread(() -> {
            while (beaconRunning) {
                try {
                    if (beaconSocket != null && !beaconSocket.isClosed()) {
                        byte[] data = buildHostJson(gamePort, statsProvider).getBytes(StandardCharsets.UTF_8);
                        DatagramPacket pkt = new DatagramPacket(
                                data, data.length, InetAddress.getByName("255.255.255.255"), DISCOVERY_PORT);
                        beaconSocket.send(pkt);
                    }
                } catch (Exception ignored) {}
                try {
                    Thread.sleep(3000);
                } catch (InterruptedException e) {
                    break;
                }
            }
        }, "Mahjong-UDP-Heartbeat");
        beaconBroadcastThread.setDaemon(true);
        beaconBroadcastThread.start();
    }

    public void stopHostBeacon() {
        beaconRunning = false;
        if (beaconSocket != null) {
            try { beaconSocket.close(); } catch (Exception ignored) {}
            beaconSocket = null;
        }
        if (beaconBroadcastThread != null) {
            beaconBroadcastThread.interrupt();
            beaconBroadcastThread = null;
        }
        beaconListenThread = null;
    }

    private String buildHostJson(int gamePort, HostStatsProvider statsProvider) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "MAHJONG_HOST_INFO");
            obj.put("app", "tongcheng-majiang");
            obj.put("protocolVersion", 2);
            obj.put("hostName", getDeviceHostName());
            obj.put("platform", "android");
            obj.put("ip", getLocalIpv4());
            obj.put("port", gamePort);
            obj.put("playerCount", statsProvider != null ? statsProvider.getPlayerCount() : 0);
            obj.put("tableCount", statsProvider != null ? statsProvider.getTableCount() : 1);
            return obj.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    /** 扫描局域网内所有活跃主机（PC / 安卓 / 鸿蒙） */
    public static void scanLanHosts(Context context, int timeoutMs, ScanCallback callback) {
        new Thread(() -> {
            Map<String, HostInfo> found = new LinkedHashMap<>();
            WifiManager.MulticastLock multicastLock = null;
            DatagramSocket socket = null;
            try {
                WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    multicastLock = wm.createMulticastLock("mahjong_discovery");
                    multicastLock.setReferenceCounted(true);
                    multicastLock.acquire();
                }

                socket = new DatagramSocket();
                socket.setBroadcast(true);
                socket.setSoTimeout(300);

                byte[] req = DISCOVER_PAYLOAD.getBytes(StandardCharsets.UTF_8);
                DatagramPacket pkt = new DatagramPacket(
                        req, req.length, InetAddress.getByName("255.255.255.255"), DISCOVERY_PORT);
                socket.send(pkt);

                long deadline = System.currentTimeMillis() + timeoutMs;
                byte[] buf = new byte[2048];
                while (System.currentTimeMillis() < deadline) {
                    try {
                        DatagramPacket resp = new DatagramPacket(buf, buf.length);
                        socket.receive(resp);
                        String json = new String(resp.getData(), 0, resp.getLength(), StandardCharsets.UTF_8);
                        JSONObject obj = new JSONObject(json);
                        if ("MAHJONG_HOST_INFO".equals(obj.optString("type")) &&
                                "tongcheng-majiang".equals(obj.optString("app"))) {
                            HostInfo info = new HostInfo();
                            info.hostName = obj.optString("hostName", "局域网主机");
                            info.platform = obj.optString("platform", "unknown");
                            info.ip = obj.optString("ip", resp.getAddress().getHostAddress());
                            info.port = obj.optInt("port", 8081);
                            info.playerCount = obj.optInt("playerCount", 0);
                            info.tableCount = obj.optInt("tableCount", 1);
                            info.lastSeen = System.currentTimeMillis();
                            found.put(info.ip + ":" + info.port, info);
                        }
                    } catch (java.net.SocketTimeoutException ignored) {
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (socket != null) try { socket.close(); } catch (Exception ignored) {}
                if (multicastLock != null && multicastLock.isHeld()) {
                    try { multicastLock.release(); } catch (Exception ignored) {}
                }
            }
            if (callback != null) {
                callback.onHostsUpdated(new ArrayList<>(found.values()));
            }
        }, "Mahjong-UDP-Scan").start();
    }
}
