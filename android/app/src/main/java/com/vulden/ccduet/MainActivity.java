package com.vulden.ccduet;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * CC Duet: the chat screens are the app's own web page, bundled inside the app.
 * Requests to Anthropic and OpenAI go out through Java (Bridge below), so no browser rules apply.
 * API keys and chats are kept in the app's private storage on this phone only.
 */
public class MainActivity extends Activity {
    private static final String TAG = "CCDuet";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START = "https://" + HOST + "/assets/www/index.html";

    private WebView web;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Map<String, HttpURLConnection> live = new ConcurrentHashMap<>();
    private final Set<String> cancelled = ConcurrentHashMap.newKeySet();
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private boolean selfTest;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Intent in = getIntent();
        selfTest = in != null && in.getBooleanExtra("selftest", false);

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (HOST.equals(u.getHost())) return false;
                String scheme = u.getScheme();
                if ("https".equals(scheme) || "http".equals(scheme) || "mailto".equals(scheme)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, u));
                    } catch (Exception e) {
                        Log.w(TAG, "No app to open a link");
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (selfTest) {
                    selfTest = false;
                    view.evaluateJavascript("window.__duetSelfTest && window.__duetSelfTest()", null);
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                String t = m.message();
                if (t != null && t.startsWith("SELFTEST")) Log.i(TAG, t);
                return true;
            }
        });

        web.addJavascriptInterface(new Bridge(), "DuetNative");
        web.loadUrl(START);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getBooleanExtra("selftest", false) && web != null) {
            web.evaluateJavascript("window.__duetSelfTest && window.__duetSelfTest()", null);
        }
        if (intent != null && web != null) {
            String tab = intent.getStringExtra("tab");
            if ("claude".equals(tab) || "duet".equals(tab) || "openai".equals(tab) || "tasks".equals(tab)) {
                web.evaluateJavascript("window.__duetTab && window.__duetTab('" + tab + "')", null);
            }
            if ("usage".equals(intent.getStringExtra("sheet"))) {
                web.evaluateJavascript("window.__duetSheet && window.__duetSheet('usage')", null);
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(window.__duetBack && window.__duetBack()) ? 'y' : 'n'", value -> {
            if (!"\"y\"".equals(value)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onDestroy() {
        for (String id : live.keySet()) cancel(id);
        pool.shutdownNow();
        if (web != null) {
            web.removeJavascriptInterface("DuetNative");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /* ---------- calls into the page ---------- */

    private void js(String fn, Object... args) {
        StringBuilder sb = new StringBuilder("window.__duetNet&&window.__duetNet.").append(fn).append('(');
        for (int i = 0; i < args.length; i++) {
            if (i > 0) sb.append(',');
            Object a = args[i];
            if (a instanceof Number) sb.append(a);
            else sb.append(JSONObject.quote(String.valueOf(a)));
        }
        sb.append(')');
        final String code = sb.toString();
        ui.post(() -> {
            if (web != null) web.evaluateJavascript(code, null);
        });
    }

    private void cancel(String id) {
        cancelled.add(id);
        final HttpURLConnection c = live.remove(id);
        if (c != null) {
            try {
                pool.execute(c::disconnect);
            } catch (Exception e) {
                // pool already stopped; the connection closes with the app
            }
        }
    }

    private static boolean allowed(URL u) {
        if (!"https".equals(u.getProtocol())) return false;
        String h = u.getHost();
        return "api.anthropic.com".equals(h) || "api.openai.com".equals(h);
    }

    private void request(String id, String url, String method, String headersJson, String body) {
        HttpURLConnection c = null;
        try {
            URL u = new URL(url);
            if (!allowed(u)) {
                js("fail", id, "This app only talks to Anthropic and OpenAI.");
                return;
            }
            c = (HttpURLConnection) u.openConnection();
            live.put(id, c);
            if (cancelled.contains(id)) return;
            c.setConnectTimeout(20000);
            c.setReadTimeout(300000);
            c.setUseCaches(false);
            c.setRequestMethod("POST".equals(method) ? "POST" : "GET");
            c.setRequestProperty("Accept-Encoding", "identity");
            JSONObject h = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
            Iterator<String> keys = h.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                c.setRequestProperty(k, h.optString(k, ""));
            }
            if (body != null && !body.isEmpty()) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = c.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int code = c.getResponseCode();
            if (cancelled.contains(id)) return;

            JSONObject rh = new JSONObject();
            for (Map.Entry<String, List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() == null || e.getValue() == null) continue;
                rh.put(e.getKey().toLowerCase(Locale.ROOT), String.join(", ", e.getValue()));
            }
            js("head", id, code, rh.toString());

            InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (stream != null) {
                try (Reader r = new InputStreamReader(stream, StandardCharsets.UTF_8)) {
                    char[] buf = new char[8192];
                    String carry = "";
                    int n;
                    while ((n = r.read(buf)) > 0) {
                        if (cancelled.contains(id)) return;
                        String chunk = carry + new String(buf, 0, n);
                        carry = "";
                        // Never split an emoji or other two-part character between two chunks.
                        if (Character.isHighSurrogate(chunk.charAt(chunk.length() - 1))) {
                            carry = chunk.substring(chunk.length() - 1);
                            chunk = chunk.substring(0, chunk.length() - 1);
                        }
                        if (!chunk.isEmpty()) js("data", id, chunk);
                    }
                    if (!carry.isEmpty()) js("data", id, carry);
                }
            }
            if (!cancelled.contains(id)) js("end", id);
        } catch (Exception e) {
            if (!cancelled.contains(id)) {
                String m = e.getMessage();
                js("fail", id, e.getClass().getSimpleName() + (m == null ? "" : ": " + m));
            }
        } finally {
            live.remove(id);
            cancelled.remove(id);
            if (c != null) c.disconnect();
        }
    }

    private static int parseColor(String s, int fallback) {
        if (s == null) return fallback;
        s = s.trim();
        try {
            if (s.startsWith("#")) {
                if (s.length() == 4) {
                    s = "#" + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3);
                }
                return Color.parseColor(s);
            }
            if (s.startsWith("rgb")) {
                String[] p = s.substring(s.indexOf('(') + 1, s.indexOf(')')).split("[,\\s/]+");
                return Color.rgb(Math.round(Float.parseFloat(p[0])), Math.round(Float.parseFloat(p[1])), Math.round(Float.parseFloat(p[2])));
            }
        } catch (Exception e) {
            // fall through
        }
        return fallback;
    }

    private static boolean isLight(int c) {
        double l = 0.2126 * Color.red(c) + 0.7152 * Color.green(c) + 0.0722 * Color.blue(c);
        return l > 160;
    }

    /** What the page can ask the app to do. */
    private class Bridge {
        @JavascriptInterface
        public void start(String id, String url, String method, String headers, String body) {
            try {
                pool.execute(() -> request(id, url, method, headers, body));
            } catch (Exception e) {
                js("fail", id, "The app is closing.");
            }
        }

        @JavascriptInterface
        public void abort(String id) {
            cancel(id);
        }

        @JavascriptInterface
        public void copy(String text) {
            ui.post(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("CC Duet", text));
            });
        }

        @JavascriptInterface
        @SuppressWarnings("deprecation")
        public void bars(String top, String nav) {
            ui.post(() -> {
                Window w = getWindow();
                int t = parseColor(top, Color.BLACK);
                int n = parseColor(nav, Color.WHITE);
                w.setStatusBarColor(t);
                w.setNavigationBarColor(n);
                View d = w.getDecorView();
                int f = d.getSystemUiVisibility();
                f = isLight(t) ? (f | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR) : (f & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
                f = isLight(n) ? (f | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR) : (f & ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
                d.setSystemUiVisibility(f);
            });
        }
    }
}
