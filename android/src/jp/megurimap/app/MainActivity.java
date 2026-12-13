package jp.megurimap.app;

import android.app.Activity;
import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.webkit.*;

// Meguri-Map を包むだけのアプリ。画面（web/）はアプリに同梱し、データ（/api）と地図タイル（/tiles）は PC のサーバー（Tailscale）から取る。
// 台帳 7 節（WebView）: 注入スクリプトは持たない。画面の側で長い処理をしない。
public class MainActivity extends Activity {
  // PC（常に起動しているデスクトップ）の Tailscale のアドレスと、担当D の入口のポート。
  // 試験の時だけ変えられる: adb shell am start -n jp.megurimap.app/.MainActivity --es origin http://127.0.0.1:8750 （default で戻す）
  static final String DEFAULT_ORIGIN = "http://127.0.0.1:8740";
  String ORIGIN = DEFAULT_ORIGIN, HOME = DEFAULT_ORIGIN + "/";
  WebView web;
  android.widget.FrameLayout root;
  static final int REQ_LOC = 7;
  static final String[] LOC_PERMS = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION };
  boolean locWanted = false; // 画面が位置を待っている（権限の確認の後に取る）
  String geoOrigin; GeolocationPermissions.Callback geoCb; // WebView の navigator.geolocation の確認待ち

  boolean hasLoc() {
    return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
  }
  // 位置を画面へ返す: window.__meguriLoc({lat,lng,acc}) か、取れない時は null
  void deliverLoc(Location l) {
    String js = l == null ? "null" : "{\"lat\":" + l.getLatitude() + ",\"lng\":" + l.getLongitude() + ",\"acc\":" + l.getAccuracy() + "}";
    web.evaluateJavascript("window.__meguriLoc&&window.__meguriLoc(" + js + ")", null);
  }
  // 今の位置を1回だけ取る。2 分以内の最後の位置（どの提供元でも新しいもの）があればそれ。
  // 無ければ fused → gps → network の順に getCurrentLocation（取れなければ次へ。全部だめなら null）
  @SuppressWarnings("MissingPermission")
  void locate() {
    if (!hasLoc()) { deliverLoc(null); return; }
    LocationManager lm = (LocationManager) getSystemService(LOCATION_SERVICE);
    java.util.List<String> on = lm.getProviders(true), order = new java.util.ArrayList<>();
    for (String p : new String[] { "fused", LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) if (on.contains(p)) order.add(p);
    Location best = null;
    for (String p : order) {
      try { Location l = lm.getLastKnownLocation(p); if (l != null && (best == null || l.getTime() > best.getTime())) best = l; } catch (Exception e) {}
    }
    if (best != null && System.currentTimeMillis() - best.getTime() < 120000) { deliverLoc(best); return; }
    tryProvider(lm, order, 0);
  }
  @SuppressWarnings("MissingPermission")
  void tryProvider(LocationManager lm, java.util.List<String> order, int i) {
    if (i >= order.size()) { deliverLoc(null); return; }
    try {
      lm.getCurrentLocation(order.get(i), null, getMainExecutor(), (l) -> { if (l != null) deliverLoc(l); else tryProvider(lm, order, i + 1); });
    } catch (Exception e) { tryProvider(lm, order, i + 1); }
  }
  void askLocation() {
    if (hasLoc()) { locate(); return; }
    locWanted = true;
    requestPermissions(LOC_PERMS, REQ_LOC);
  }
  @Override public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
    if (code != REQ_LOC) return;
    boolean ok = hasLoc();
    if (geoCb != null) { geoCb.invoke(geoOrigin, ok, false); geoCb = null; }
    if (locWanted) { locWanted = false; if (ok) locate(); else deliverLoc(null); }
  }

  static String mimeOf(String p) {
    String e = p.substring(p.lastIndexOf('.') + 1).toLowerCase();
    switch (e) {
      case "html": return "text/html"; case "js": case "mjs": return "text/javascript"; case "css": return "text/css";
      case "json": return "application/json"; case "svg": return "image/svg+xml"; case "png": return "image/png";
      default: return "application/octet-stream";
    }
  }

  // 画面からの呼び出し（外部アプリを開く・触覚）。画面の操作と同じ瞬間に鳴らす（台帳 3.D）
  public class Bridge {
    @JavascriptInterface public void openExternal(String url) {
      runOnUiThread(() -> { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception e) {} });
    }
    @JavascriptInterface public void requestLocation() { runOnUiThread(MainActivity.this::askLocation); }
    @JavascriptInterface public void haptic(String kind) {
      runOnUiThread(() -> {
        int c = "confirm".equals(kind) ? HapticFeedbackConstants.CONFIRM : "reject".equals(kind) ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.CLOCK_TICK;
        web.performHapticFeedback(c);
      });
    }
  }

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    android.content.SharedPreferences pref = getSharedPreferences("mm", MODE_PRIVATE);
    String o = getIntent().getStringExtra("origin");
    if (o != null) pref.edit().putString("origin", "default".equals(o) ? DEFAULT_ORIGIN : o).apply();
    ORIGIN = pref.getString("origin", DEFAULT_ORIGIN);
    HOME = ORIGIN + "/";
    Window w = getWindow();
    int bg = 0xFFF6F5F1;
    w.setStatusBarColor(bg); w.setNavigationBarColor(bg);
    w.getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
    WebView.setWebContentsDebuggingEnabled(true);
    web = new WebView(this);
    // 中身は自分の中でスクロールする。WebView のスクロールバーが消える描画（タップごとの約17コマ）を出さない（台帳 2.6.C）
    web.setVerticalScrollBarEnabled(false); web.setHorizontalScrollBarEnabled(false);
    web.setOverScrollMode(View.OVER_SCROLL_NEVER);
    root = new android.widget.FrameLayout(this);
    root.setBackgroundColor(bg);
    root.addView(web, new android.widget.FrameLayout.LayoutParams(-1, -1)); // MATCH_PARENT（しないと 100dvh が 0。台帳 1.A）
    setContentView(root);
    // 端まで描かれる版でも、時計・ナビゲーションバー・キーボードの分だけ余白を取る（台帳 4.C）
    root.setOnApplyWindowInsetsListener((v, ins) -> {
      android.graphics.Insets bars = ins.getInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.ime());
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
      return android.view.WindowInsets.CONSUMED;
    });
    root.requestApplyInsets();
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true); s.setDomStorageEnabled(true); s.setAllowFileAccess(false);
    s.setUseWideViewPort(true); s.setLoadWithOverviewMode(true);
    s.setSupportMultipleWindows(false); // window.open は同じ WebView の移動になり、下の shouldOverrideUrlLoading で外へ出す
    web.addJavascriptInterface(new Bridge(), "MeguriNative");
    web.setWebViewClient(new WebViewClient() {
      // 画面（HTML・JS・CSS・地図の部品・見本）は同梱のものを返す。通信が要るのは /api と /tiles だけ
      @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
        Uri u = r.getUrl();
        if (!"GET".equals(r.getMethod()) || !u.toString().startsWith(ORIGIN)) return null;
        String p = u.getPath(); if (p == null || p.equals("/")) p = "/index.html";
        if (p.startsWith("/api/") || p.startsWith("/tiles/") || p.contains("..")) return null;
        try {
          java.io.InputStream in = getAssets().open("web" + p);
          String mime = mimeOf(p);
          return new WebResourceResponse(mime, mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") ? "utf-8" : null, in);
        } catch (java.io.IOException e) { return null; }
      }
      // 自分のアドレス以外（出典のページ・Google マップ）は、端末のアプリで開く
      @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
        Uri u = r.getUrl();
        if (u.toString().startsWith(ORIGIN)) return false;
        try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception e) {}
        return true;
      }
    });
    s.setGeolocationEnabled(true);
    web.setWebChromeClient(new WebChromeClient() {
      // navigator.geolocation（127.0.0.1 など安全な配信元の時）: 端末の権限があれば許可、無ければ確認を出してから答える
      @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
        if (hasLoc()) { cb.invoke(origin, true, false); return; }
        geoOrigin = origin; geoCb = cb;
        requestPermissions(LOC_PERMS, REQ_LOC);
      }
    });
    if (b != null) web.restoreState(b);
    else web.loadUrl(HOME + (planQuery(getIntent()) != null ? planQuery(getIntent()) : getIntent().getStringExtra("query") != null ? getIntent().getStringExtra("query") : ""));
  }

  // 外のアプリ（Pocket-Agent）から extra "plan" でプランの id を受ける。起動時は ?plan=<id>、開いている時はページの __meguriOpen へ渡す
  static String planQuery(Intent i) {
    String id = i == null ? null : i.getStringExtra("plan");
    return id != null && id.matches("[A-Za-z0-9_-]{1,64}") ? "?plan=" + id : null;
  }
  @Override protected void onNewIntent(Intent i) {
    super.onNewIntent(i);
    setIntent(i);
    String q = planQuery(i);
    if (q != null && web != null) web.evaluateJavascript("window.__meguriOpen?__meguriOpen('" + q.substring(6) + "'):'no'", null);
  }

  @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }
  @Override protected void onPause() { super.onPause(); web.onPause(); }
  @Override protected void onResume() { super.onResume(); web.onResume(); }
  @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }
}
