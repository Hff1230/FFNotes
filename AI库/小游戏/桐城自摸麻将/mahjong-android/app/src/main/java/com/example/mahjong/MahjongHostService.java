package com.example.mahjong;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.annotation.Nullable;

/**
 * 安卓主机前台保活服务
 * - 独立持有 MahjongServer（HTTP + WebSocket 8081）与 LanDiscovery（UDP 41234）
 * - 房主切入 MainActivity 游玩或短暂切后台时，主机服务持续在线不中断
 */
public class MahjongHostService extends Service {
    public static final String ACTION_START = "com.example.mahjong.ACTION_START_HOST";
    public static final String ACTION_STOP = "com.example.mahjong.ACTION_STOP_HOST";
    private static final String CHANNEL_ID = "mahjong_host_channel";
    private static final int NOTIF_ID = 8081;

    private static volatile boolean running = false;
    private static volatile String currentUrl = "";
    private static MahjongServer serverInstance;
    private static LanDiscovery discoveryInstance;

    private PowerManager.WakeLock wakeLock;

    public static boolean isRunning() {
        return running;
    }

    public static String getHostUrl() {
        return currentUrl;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            stopHost();
            stopSelf();
            return START_NOT_STICKY;
        }
        startHost();
        return START_STICKY;
    }

    private synchronized void startHost() {
        if (running) return;
        try {
            createNotificationChannel();
            String ip = LanDiscovery.getLocalIpv4();
            currentUrl = "http://" + ip + ":" + MahjongServer.DEFAULT_PORT;
            startForeground(NOTIF_ID, buildNotification("主机运行中 · " + currentUrl));

            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TongchengMahjong::HostWakeLock");
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            }

            serverInstance = new MahjongServer(getApplicationContext(), MahjongServer.DEFAULT_PORT);
            serverInstance.start();

            discoveryInstance = new LanDiscovery();
            discoveryInstance.startHostBeacon(MahjongServer.DEFAULT_PORT, new LanDiscovery.HostStatsProvider() {
                @Override
                public int getPlayerCount() {
                    return serverInstance != null ? serverInstance.getHumanPlayerCount() : 0;
                }

                @Override
                public int getTableCount() {
                    return serverInstance != null ? serverInstance.getTableCount() : 1;
                }
            });

            running = true;
        } catch (Exception e) {
            e.printStackTrace();
            stopHost();
            stopSelf();
        }
    }

    private synchronized void stopHost() {
        running = false;
        currentUrl = "";
        if (discoveryInstance != null) {
            discoveryInstance.stopHostBeacon();
            discoveryInstance = null;
        }
        if (serverInstance != null) {
            serverInstance.stop();
            serverInstance = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
            wakeLock = null;
        }
        stopForeground(true);
    }

    @Override
    public void onDestroy() {
        stopHost();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "桐城麻将局域网主机", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("保持局域网麻将主机后台稳定运行");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String content) {
        Intent openIntent = new Intent(this, ServerActivity.class);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT |
                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        return builder
                .setContentTitle("桐城自摸麻将 · 局域网主机")
                .setContentText(content)
                .setSmallIcon(android.R.drawable.ic_menu_share)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }
}
