package com.example.mahjong;

import android.app.AlertDialog;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AppCompatActivity;
import java.util.ArrayList;
import java.util.List;

/**
 * 联机入口页：
 * 1. 自动扫描局域网内 PC / 安卓 / 鸿蒙 主机，一键加入
 * 2. 防双主机冲突：局域网已有主机时提醒优先加入，避免分裂房间
 * 3. 本机作为主机时通过 MahjongHostService 前台保活，并可直接进入 127.0.0.1:8081 同桌游玩
 */
public class ServerActivity extends AppCompatActivity {
    private Button btnSmartPlay;
    private Button btnCreateRoom;
    private Button btnStopHost;
    private Button btnJoinRoom;
    private Button btnRefreshScan;
    private TextView tvStatus;
    private TextView tvScanStatus;
    private LinearLayout hostListContainer;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<LanDiscovery.HostInfo> discoveredHosts = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_server);

        btnSmartPlay = findViewById(R.id.btnSmartPlay);
        btnCreateRoom = findViewById(R.id.btnCreateRoom);
        btnStopHost = findViewById(R.id.btnStopHost);
        btnJoinRoom = findViewById(R.id.btnJoinRoom);
        btnRefreshScan = findViewById(R.id.btnRefreshScan);
        tvStatus = findViewById(R.id.tvStatus);
        tvScanStatus = findViewById(R.id.tvScanStatus);
        hostListContainer = findViewById(R.id.hostListContainer);

        btnSmartPlay.setOnClickListener(v -> smartAutoJoinOrHost());
        btnCreateRoom.setOnClickListener(v -> onClickHostButton());
        btnStopHost.setOnClickListener(v -> stopLocalHost());
        btnJoinRoom.setOnClickListener(v -> startActivity(new Intent(ServerActivity.this, MainActivity.class)));
        btnRefreshScan.setOnClickListener(v -> startLanScan());

        refreshHostUi();
        startLanScan();
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshHostUi();
    }

    /** 一键智能联机（脱离PC）：先扫描1.5秒，有局域网手机主机则自动加入，无主机则本机自动升为主机 */
    private void smartAutoJoinOrHost() {
        if (MahjongHostService.isRunning()) {
            openGameUrl("http://127.0.0.1:" + MahjongServer.DEFAULT_PORT, true, MahjongHostService.getHostUrl());
            return;
        }
        btnSmartPlay.setEnabled(false);
        btnSmartPlay.setText("正在搜索局域网主机...");
        LanDiscovery.scanLanHosts(this, 1500, hosts -> handler.post(() -> {
            btnSmartPlay.setEnabled(true);
            btnSmartPlay.setText("🎮 智能联机（自动加入或开启本机主机）");
            discoveredHosts.clear();
            discoveredHosts.addAll(hosts);
            renderDiscoveredHosts();
            if (!hosts.isEmpty()) {
                LanDiscovery.HostInfo target = hosts.get(0);
                Toast.makeText(this, "已自动发现主机：" + target.hostName + "，正在加入...", Toast.LENGTH_SHORT).show();
                openGameUrl(target.getUrl(), false, target.hostName);
            } else {
                Toast.makeText(this, "局域网暂无主机，本机自动开启主机模式", Toast.LENGTH_SHORT).show();
                startLocalHostAndEnter();
            }
        }));
    }

    private void startLanScan() {
        tvScanStatus.setText("正在扫描局域网主机（支持电脑 / 安卓 / 鸿蒙）...");
        btnRefreshScan.setEnabled(false);
        LanDiscovery.scanLanHosts(this, 1600, hosts -> handler.post(() -> {
            btnRefreshScan.setEnabled(true);
            discoveredHosts.clear();
            discoveredHosts.addAll(hosts);
            renderDiscoveredHosts();
        }));
    }

    private void renderDiscoveredHosts() {
        hostListContainer.removeAllViews();
        if (discoveredHosts.isEmpty()) {
            tvScanStatus.setText("未发现局域网主机，可点击下方「作为主机启动」或手动输入 IP。");
            return;
        }
        tvScanStatus.setText("发现 " + discoveredHosts.size() + " 台局域网主机，点击直接加入：");
        for (final LanDiscovery.HostInfo host : discoveredHosts) {
            Button item = new Button(this);
            item.setAllCaps(false);
            item.setText("🎮 " + host.hostName + "\n" + host.getUrl() + " · 在线 " + host.playerCount + " 人");
            item.setTextColor(0xFFFFFFFF);
            item.setBackgroundColor(0xFF1F5439);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            lp.topMargin = 10;
            item.setLayoutParams(lp);
            item.setPadding(24, 20, 24, 20);
            item.setOnClickListener(v -> openGameUrl(host.getUrl(), false, host.hostName));
            hostListContainer.addView(item);
        }
    }

    private void onClickHostButton() {
        if (MahjongHostService.isRunning()) {
            openGameUrl("http://127.0.0.1:" + MahjongServer.DEFAULT_PORT, true, MahjongHostService.getHostUrl());
            return;
        }

        // 防双主机冲突检查：如果局域网已有其他主机，提示用户优先加入
        if (!discoveredHosts.isEmpty()) {
            LanDiscovery.HostInfo first = discoveredHosts.get(0);
            new AlertDialog.Builder(this)
                    .setTitle("局域网已存在主机")
                    .setMessage("已发现 " + first.hostName + "（" + first.getUrl() + "）。\n为避免大家分散到不同主机，建议直接加入；仍要在本机另开主机吗？")
                    .setPositiveButton("直接加入已有主机", (d, w) -> openGameUrl(first.getUrl(), false, first.hostName))
                    .setNeutralButton("仍开启本机主机", (d, w) -> startLocalHostAndEnter())
                    .setNegativeButton("取消", null)
                    .show();
            return;
        }
        startLocalHostAndEnter();
    }

    private void startLocalHostAndEnter() {
        Intent serviceIntent = new Intent(this, MahjongHostService.class);
        serviceIntent.setAction(MahjongHostService.ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(serviceIntent);
        } else {
            startService(serviceIntent);
        }
        Toast.makeText(this, "正在启动本机主机服务...", Toast.LENGTH_SHORT).show();

        handler.postDelayed(() -> {
            refreshHostUi();
            if (MahjongHostService.isRunning()) {
                openGameUrl("http://127.0.0.1:" + MahjongServer.DEFAULT_PORT, true, MahjongHostService.getHostUrl());
            }
        }, 650);
    }

    private void stopLocalHost() {
        Intent serviceIntent = new Intent(this, MahjongHostService.class);
        serviceIntent.setAction(MahjongHostService.ACTION_STOP);
        startService(serviceIntent);
        handler.postDelayed(() -> {
            refreshHostUi();
            Toast.makeText(this, "本机主机已停止", Toast.LENGTH_SHORT).show();
        }, 250);
    }

    private void refreshHostUi() {
        if (MahjongHostService.isRunning()) {
            String url = MahjongHostService.getHostUrl();
            btnCreateRoom.setText("进入本机牌桌（主机运行中）");
            btnStopHost.setVisibility(View.VISIBLE);
            tvStatus.setVisibility(View.VISIBLE);
            tvStatus.setText("主机已就绪！其他安卓 / 鸿蒙 / 电脑打开：\n" + url);
        } else {
            btnCreateRoom.setText("作为主机启动并进入游戏");
            btnStopHost.setVisibility(View.GONE);
            tvStatus.setVisibility(View.GONE);
        }
    }

    private void openGameUrl(String url, boolean isHost, String hostDisplay) {
        Intent intent = new Intent(this, MainActivity.class);
        intent.putExtra(MainActivity.EXTRA_SERVER_URL, url);
        intent.putExtra(MainActivity.EXTRA_IS_HOST, isHost);
        intent.putExtra(MainActivity.EXTRA_HOST_DISPLAY, hostDisplay);
        startActivity(intent);
    }
}
