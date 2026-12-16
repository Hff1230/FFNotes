package com.example.mahjong;

import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AppCompatActivity;

public class MainActivity extends AppCompatActivity {
    public static final String EXTRA_SERVER_URL = "extra_server_url";
    public static final String EXTRA_IS_HOST = "extra_is_host";
    public static final String EXTRA_HOST_DISPLAY = "extra_host_display";

    private WebView webView;
    private EditText etIp;
    private EditText etPort;
    private Button btnConnect;
    private Button btnBack;
    private ProgressBar progressBar;
    private LinearLayout loginLayout;
    private TextView tvHostBanner;
    private boolean isHostMode = false;

    private static final String PREFS_NAME = "server_prefs";
    private static final String KEY_IP = "server_ip";
    private static final String KEY_PORT = "server_port";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        etIp = findViewById(R.id.etServerIp);
        etPort = findViewById(R.id.etServerPort);
        btnConnect = findViewById(R.id.btnConnect);
        btnBack = findViewById(R.id.btnBack);
        progressBar = findViewById(R.id.progressBar);
        loginLayout = findViewById(R.id.loginLayout);
        webView = findViewById(R.id.webView);
        tvHostBanner = findViewById(R.id.tvHostBanner);

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        etIp.setText(prefs.getString(KEY_IP, "192.168.1.100"));
        etPort.setText(prefs.getString(KEY_PORT, "8081"));

        btnConnect.setOnClickListener(v -> connectToServer());
        btnBack.setOnClickListener(v -> finish());

        // 若从局域网主机发现或本机主机直接传入 URL，自动直连进入游戏
        String directUrl = getIntent().getStringExtra(EXTRA_SERVER_URL);
        isHostMode = getIntent().getBooleanExtra(EXTRA_IS_HOST, false);
        String hostDisplay = getIntent().getStringExtra(EXTRA_HOST_DISPLAY);
        if (directUrl != null && !directUrl.isEmpty()) {
            if (isHostMode && tvHostBanner != null) {
                tvHostBanner.setVisibility(View.VISIBLE);
                tvHostBanner.setText("主机运行中 · " + (hostDisplay != null ? hostDisplay : directUrl));
            }
            loadGameInWebView(directUrl);
        }
    }

    private void connectToServer() {
        String ip = etIp.getText().toString().trim();
        String port = etPort.getText().toString().trim();

        if (ip.isEmpty()) {
            Toast.makeText(this, "请输入主机IP地址", Toast.LENGTH_SHORT).show();
            return;
        }

        int portNum;
        try {
            portNum = Integer.parseInt(port);
        } catch (NumberFormatException e) {
            Toast.makeText(this, "端口号无效", Toast.LENGTH_SHORT).show();
            return;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putString(KEY_IP, ip).putString(KEY_PORT, String.valueOf(portNum)).apply();

        loadGameInWebView("http://" + ip + ":" + portNum);
    }

    private void loadGameInWebView(String url) {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String loadedUrl) {
                progressBar.setVisibility(View.GONE);
            }
        });

        loginLayout.setVisibility(View.GONE);
        progressBar.setVisibility(View.VISIBLE);
        webView.setVisibility(View.VISIBLE);
        webView.loadUrl(url);
    }

    @Override
    public void onBackPressed() {
        if (webView.getVisibility() == View.VISIBLE) {
            String msg = isHostMode
                    ? "返回大厅页后，本机主机将继续在后台运行（其他玩家不会断线）。确认返回？"
                    : "确认断开当前牌桌并返回连接页？";
            new AlertDialog.Builder(this)
                    .setTitle("返回提示")
                    .setMessage(msg)
                    .setPositiveButton("返回", (d, w) -> finish())
                    .setNegativeButton("继续游戏", null)
                    .show();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
