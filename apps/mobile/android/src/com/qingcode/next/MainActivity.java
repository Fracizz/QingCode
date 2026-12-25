package com.qingcode.next;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.RoundedCorner;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.window.OnBackInvokedDispatcher;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

public final class MainActivity extends Activity implements NativeBridge.Callback {
  private static final String ORIGIN = "https://appassets.androidplatform.net";
  private static final String ORIGIN_HOST = "appassets.androidplatform.net";
  private static final String ASSET_PREFIX = ORIGIN + "/assets/web/";
  private static final String ASSET_ROOT = "web/";
  private static final String START_URL = ASSET_PREFIX + "index.html";
  private static final int BACKGROUND = 0xFF0E1110;
  private static final String CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
    + "connect-src 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

  private WebView webView;
  private NativeBridge bridge;
  private LaunchGuard launchGuard;
  private ShareInbox shareInbox;
  private boolean webStarted;
  private volatile boolean destroyed;
  private volatile boolean resumed;
  private long pausedAt = -1L;
  private boolean desktopConnectionActive;
  private boolean connectionServiceStarted;
  private boolean backPending;
  private final AtomicLong pendingDelivery = new AtomicLong();
  private ConnectivityManager connectivity;
  private ConnectivityManager.NetworkCallback networkCallback;
  private Network defaultNetwork;
  private long networkRevision;
  /** 状态栏高度（CSS px）：页面画到状态栏下面，由前端自己留出这段空白。 */
  private float safeTopCss;
  private float safeLeftCss;
  private float safeRightCss;
  /** 输入框避开底部圆角还需抬高的距离（CSS px）；读不到圆角时为负，页面用默认间距。 */
  private float cornerGapCss = -1;
  private final AtomicReference<String> pendingPairing = new AtomicReference<>();

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    launchGuard = new LaunchGuard(this);
    shareInbox = new ShareInbox(this);
    configureWindow();
    applyKeepScreenOn();

    FrameLayout root = new FrameLayout(this);
    root.setBackgroundColor(BACKGROUND);
    configureInsets(root);
    webView = new WebView(this);
    webView.setBackgroundColor(BACKGROUND);
    webView.setFitsSystemWindows(false);
    root.addView(webView, new FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    configureWebView(webView);
    bridge = new NativeBridge(this, this, shareInbox);
    webView.addJavascriptInterface(bridge, "QnNative");
    setContentView(root);
    root.requestApplyInsets();
    capturePairingIntent(getIntent());
    if (saved == null) captureShareIntent(getIntent());
    if (Build.VERSION.SDK_INT >= 33) {
      getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::onBackPressed);
    }
    watchDefaultNetwork();
  }

  private void watchDefaultNetwork() {
    connectivity = getSystemService(ConnectivityManager.class);
    if (connectivity == null) return;
    observeNetwork(connectivity.getActiveNetwork());
    networkCallback = new ConnectivityManager.NetworkCallback() {
      @Override public void onAvailable(Network network) {
        if (destroyed) return;
        long revision = observeNetwork(network);
        if (revision < 0) return;
        if (!resumed && connectionServiceStarted && bridge != null) bridge.restartEvents();
        // 默认路由变化后旧 socket 可能还没报错，立即让页面检查连接。
        if (webView != null) webView.evaluateJavascript(
          "if (typeof window.__qnNetworkAvailable === 'function') window.__qnNetworkAvailable(" + revision + ")", null);
      }

      @Override public void onLost(Network network) {
        if (destroyed) return;
        long revision = forgetNetwork(network);
        if (revision < 0) return;
        if (!resumed && connectionServiceStarted && bridge != null) bridge.restartEvents();
        if (webView != null) webView.evaluateJavascript(
          "if (typeof window.__qnNetworkLost === 'function') window.__qnNetworkLost(" + revision + ")", null);
      }
    };
    connectivity.registerDefaultNetworkCallback(networkCallback, new Handler(Looper.getMainLooper()));
  }

  private synchronized long observeNetwork(Network network) {
    if (Objects.equals(defaultNetwork, network)) return -1;
    defaultNetwork = network;
    PinnedHttps.forgetConnections();
    return ++networkRevision;
  }

  private synchronized long forgetNetwork(Network network) {
    return network.equals(defaultNetwork) ? observeNetwork(null) : -1;
  }

  @Override public synchronized String networkState() {
    if (connectivity == null) return "null";
    // 唤醒和手动重试都读取系统当前路由，避免继续使用锁屏期间残留的网络状态。
    observeNetwork(connectivity.getActiveNetwork());
    return "{\"revision\":" + networkRevision + ",\"available\":" + (defaultNetwork != null) + "}";
  }

  @Override protected void onResume() {
    super.onResume();
    resumed = true;
    beginWebLaunch();
    BackgroundDownloads.get(this).resumeIfNeeded();
    DesktopConnectionService.setBackground(false);
    if (bridge != null) bridge.setEventsEnabled(true);
    updateConnectionService();
    if (webView != null) {
      long awayMs = pausedAt < 0 ? 0 : SystemClock.elapsedRealtime() - pausedAt;
      pausedAt = -1L;
      webView.onResume();
      syncSystemTheme(getResources().getConfiguration());
      webView.evaluateJavascript("if (typeof window.__qnResume === 'function') window.__qnResume(" + awayMs + ")", null);
    }
  }

  @Override protected void onPause() {
    resumed = false;
    launchGuard.background(isFinishing());
    DesktopConnectionService.setBackground(connectionServiceStarted);
    pausedAt = SystemClock.elapsedRealtime();
    // 后台连接开启时 WebView 不暂停，页面可能仍是 visible；显式通知页面把排队消息交给电脑代发。
    if (webView != null) webView.evaluateJavascript("if (typeof window.__qnPause === 'function') window.__qnPause()", null);
    if (!connectionServiceStarted) {
      if (bridge != null) bridge.setEventsEnabled(false);
      if (webView != null) webView.onPause();
    }
    super.onPause();
  }

  @Override public void onConfigurationChanged(Configuration config) {
    super.onConfigurationChanged(config);
    syncSystemTheme(config);
  }

  private void syncSystemTheme(Configuration config) {
    if (webView == null) return;
    boolean light = (config.uiMode & Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES;
    webView.evaluateJavascript("if (typeof window.__qnSystemTheme === 'function') window.__qnSystemTheme(" + light + ")", null);
  }

  @Override public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    // 锁屏上点按后，onResume 可能早于系统解锁。获得焦点时再尝试领取去向。
    if (hasFocus && resumed && webView != null && !destroyed) {
      beginWebLaunch();
      webView.evaluateJavascript("window.dispatchEvent(new Event('qn-notification-focus'))", null);
      notifyShares();
    }
  }

  private void beginWebLaunch() {
    android.app.KeyguardManager keyguard = getSystemService(android.app.KeyguardManager.class);
    if (keyguard != null && keyguard.isDeviceLocked()) return;
    launchGuard.foreground();
    if (!webStarted && webView != null) {
      webStarted = true;
      webView.loadUrl(START_URL);
    }
  }

  @Override public boolean launchSafeMode() { return launchGuard.safeMode(); }

  @Override public void openNormalLaunch() {
    runOnUiThread(() -> {
      if (!resumed || destroyed || webView == null || !launchGuard.safeMode()) return;
      var keyguard = getSystemService(android.app.KeyguardManager.class);
      if (keyguard != null && keyguard.isDeviceLocked()) return;
      launchGuard.openNormally();
      webView.reload();
    });
  }

  @Override protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    if (captureShareIntent(intent)) return;
    if (!capturePairingIntent(intent) || webView == null) return;
    String link = pendingPairing.get();
    if (link == null) return;
    webView.evaluateJavascript("typeof window.__qnPairLink === 'function' && window.__qnPairLink("
      + Json.quote(link) + ") === true", value -> {
        if ("true".equals(value)) pendingPairing.compareAndSet(link, null);
      });
  }

  private boolean captureShareIntent(Intent intent) {
    if (!ShareInbox.accepts(intent)) return false;
    // 不把分享内容留在 Activity 的启动 Intent 里，重建时由待处理队列恢复。
    setIntent(new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN));
    shareInbox.capture(intent, this::notifyShares, () -> {
      if (canReadShares()) android.widget.Toast.makeText(this, R.string.share_inbox_unavailable, android.widget.Toast.LENGTH_LONG).show();
    });
    return true;
  }

  private void notifyShares() {
    if (canReadShares() && webView != null) {
      webView.evaluateJavascript("window.dispatchEvent(new Event('qn-share-changed'))", null);
    }
  }

  @Override public boolean canReadShares() {
    if (!resumed || destroyed) return false;
    var keyguard = getSystemService(android.app.KeyguardManager.class);
    return keyguard == null || !keyguard.isDeviceLocked();
  }

  @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (bridge != null) bridge.onActivityResult(requestCode, resultCode, data);
  }

  @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    if (bridge != null) bridge.onRequestPermissionsResult(requestCode);
  }

  private boolean capturePairingIntent(Intent intent) {
    if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
    String link = NativeFileRules.pairingLink(intent.getDataString());
    if (link == null) return false;
    pendingPairing.set(link);
    // 创建 Activity 时去掉链接中的配对密码或加入码，避免系统重建时重复导入。
    setIntent(new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN));
    return true;
  }

  @Override public String takePairingLink() {
    return pendingPairing.getAndSet(null);
  }

  @Override public boolean canShowSystemUi() {
    return resumed && !isFinishing() && webView != null && isInternalAssetUrl(webView.getUrl());
  }

  @Override public boolean backgroundConnectionEnabled() {
    return getSharedPreferences("app_preferences", MODE_PRIVATE).getBoolean("background_connection", true);
  }

  @Override public void setBackgroundConnectionEnabled(boolean enabled) {
    getSharedPreferences("app_preferences", MODE_PRIVATE).edit().putBoolean("background_connection", enabled).apply();
    runOnUiThread(this::updateConnectionService);
  }

  @Override public boolean keepScreenOn() {
    return getSharedPreferences("app_preferences", MODE_PRIVATE).getBoolean("keep_screen_on", false);
  }

  @Override public void setKeepScreenOn(boolean enabled) {
    getSharedPreferences("app_preferences", MODE_PRIVATE).edit().putBoolean("keep_screen_on", enabled).apply();
    runOnUiThread(this::applyKeepScreenOn);
  }

  private void applyKeepScreenOn() {
    if (destroyed) return;
    // 窗口标志只在 Activity 可见时生效，退到后台后由系统恢复熄屏行为。
    if (keepScreenOn()) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
  }

  @Override public void setSystemBars(boolean light, Integer background) {
    int color = background != null ? background : light ? Color.WHITE : BACKGROUND;
    runOnUiThread(() -> {
      if (destroyed) return;
      Window window = getWindow();
      if (Build.VERSION.SDK_INT >= 30) {
        WindowInsetsController controller = window.getInsetsController();
        if (controller == null) return;
        int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        controller.setSystemBarsAppearance(light ? mask : 0, mask);
        // 沉浸式窗口由 WebView 绘制顶部和两侧，底部的原生留白与页面同色。
        if (webView != null && webView.getParent() instanceof View) {
          ((View) webView.getParent()).setBackgroundColor(color);
        }
      } else {
        int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        window.getDecorView().setSystemUiVisibility(light ? flags : 0);
        window.setStatusBarColor(color);
        window.setNavigationBarColor(color);
      }
    });
  }

  @Override public void setDesktopConnectionActive(boolean active) {
    runOnUiThread(() -> {
      desktopConnectionActive = active;
      updateConnectionService();
    });
  }

  @Override public void refreshLanguage() {
    runOnUiThread(() -> {
      if (destroyed) return;
      DesktopConnectionService.renameChannel(this);
      ProjectDownloadService.renameChannel(this);
      if (!connectionServiceStarted) return;
      try {
        startForegroundService(new Intent(this, DesktopConnectionService.class));
      } catch (IllegalStateException | SecurityException ignored) {
        // 系统限制启动时保留旧文字，下次启动服务时更新。
      }
    });
  }

  private void updateConnectionService() {
    if (destroyed) return;
    Intent intent = new Intent(this, DesktopConnectionService.class);
    if (!desktopConnectionActive || !backgroundConnectionEnabled()) {
      if (connectionServiceStarted) {
        stopService(intent);
        connectionServiceStarted = false;
        DesktopConnectionService.setBackground(false);
        if (!resumed) {
          if (bridge != null) bridge.setEventsEnabled(false);
          if (webView != null) webView.onPause();
        }
      }
    } else if (resumed && !connectionServiceStarted) {
      try {
        startForegroundService(intent);
        connectionServiceStarted = true;
      } catch (IllegalStateException | SecurityException ignored) {
        // 后台启动受系统限制，回到前台后再尝试。
      }
    }
  }

  @Override protected void onDestroy() {
    destroyed = true;
    if (networkCallback != null) connectivity.unregisterNetworkCallback(networkCallback);
    if (connectionServiceStarted) stopService(new Intent(this, DesktopConnectionService.class));
    if (bridge != null) bridge.close();
    if (webView != null) {
      webView.removeJavascriptInterface("QnNative");
      webView.stopLoading();
      webView.destroy();
      webView = null;
    }
    super.onDestroy();
  }

  @Override public void send(String json) {
    // 大图片的回调字符串在桥接线程准备，主线程只负责派发。
    String script = "(function(){try{return typeof window.__qnNativeCallback==='function'"
      + " ? (window.__qnNativeCallback(" + Json.quote(json) + "), true) : false}"
      + "catch(e){return false}})()";
    long cost = script.length();
    // 记下尚未在页面执行完的长度。后台时页面可能被降频，桥接层据此断开积压的事件流，避免内存被撑爆。
    pendingDelivery.addAndGet(cost);
    runOnUiThread(new Runnable() {
      @Override public void run() {
        if (destroyed || webView == null) {
          releaseDelivery(cost);
          return;
        }
        try {
          webView.evaluateJavascript(script, value -> releaseDelivery(cost));
        } catch (RuntimeException ignored) {
          // 页面卸载过程中 JS 执行失败无需向原生层回传。
          releaseDelivery(cost);
        }
      }
    });
  }

  private void releaseDelivery(long cost) {
    // 页面重载时计数已清零，旧页面迟到的回调不能把它减成负数。
    pendingDelivery.updateAndGet(value -> Math.max(0, value - cost));
  }

  @Override public long pendingDeliveryChars() {
    return pendingDelivery.get();
  }

  @Override public void onBackPressed() {
    if (webView == null) {
      finish();
      return;
    }
    if (backPending) return;
    backPending = true;
    final AtomicBoolean settled = new AtomicBoolean(false);
    final Handler handler = new Handler(Looper.getMainLooper());
    final Runnable fallback = new Runnable() {
      @Override public void run() {
        if (settled.compareAndSet(false, true)) {
          backPending = false;
          finish();
        }
      }
    };
    handler.postDelayed(fallback, 1000);
    try {
      webView.evaluateJavascript(
        "(function(){try{return typeof window.__qnBack === 'function'"
          + " && window.__qnBack() === true}catch(e){return false}})()",
        new ValueCallback<String>() {
          @Override public void onReceiveValue(String value) {
            if (settled.compareAndSet(false, true)) {
              handler.removeCallbacks(fallback);
              backPending = false;
              if (!"true".equals(value)) finish();
            }
          }
        });
    } catch (RuntimeException ignored) {
      if (settled.compareAndSet(false, true)) {
        handler.removeCallbacks(fallback);
        backPending = false;
        finish();
      }
    }
  }

  private void configureWindow() {
    Window window = getWindow();
    window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
    window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
    window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    if (Build.VERSION.SDK_INT >= 30) {
      window.setDecorFitsSystemWindows(false);
      window.setStatusBarColor(Color.TRANSPARENT);
      window.setNavigationBarColor(Color.TRANSPARENT);
      window.setNavigationBarDividerColor(Color.TRANSPARENT);
      window.setNavigationBarContrastEnforced(false);
      WindowManager.LayoutParams attributes = window.getAttributes();
      attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
      window.setAttributes(attributes);
    } else {
      window.setStatusBarColor(BACKGROUND);
      window.setNavigationBarColor(BACKGROUND);
    }
    // 冷启动先按默认深色显示，由 WebView 根据已保存主题同步系统栏。
    View decor = window.getDecorView();
    decor.setSystemUiVisibility(0);
  }

  private void configureInsets(View root) {
    if (Build.VERSION.SDK_INT < 30) return;
    root.setOnApplyWindowInsetsListener((view, windowInsets) -> {
      // 键盘、刘海和系统栏由原生层合并，WebView 只计算实际可用大小。
      Insets safe = windowInsets.getInsets(WindowInsets.Type.systemBars()
        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
      // 顶部和左右不由原生让位：WebView 铺到状态栏、刘海和侧边导航栏下方，距离交给页面的 --qn-safe-*。
      view.setPadding(0, 0, 0, safe.bottom);
      Insets top = windowInsets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
      float density = getResources().getDisplayMetrics().density;
      safeTopCss = top.top / density;
      safeLeftCss = safe.left / density;
      safeRightCss = safe.right / density;
      cornerGapCss = cornerGap(windowInsets, safe, density);
      pushSafeArea();
      return WindowInsets.CONSUMED;
    });
  }

  /** Android 12 起才能读到屏幕圆角；分屏等窗口不贴屏幕角时同样读不到。 */
  private static float cornerGap(WindowInsets windowInsets, Insets safe, float density) {
    if (Build.VERSION.SDK_INT < 31) return -1;
    RoundedCorner left = windowInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_LEFT);
    RoundedCorner right = windowInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_RIGHT);
    if (left == null && right == null) return -1;
    int radius = Math.max(left == null ? 0 : left.getRadius(), right == null ? 0 : right.getRadius());
    return ScreenCorner.extraBottomGap(radius / density, safe.bottom / density, Math.min(safe.left, safe.right) / density);
  }

  private void pushSafeArea() {
    if (destroyed || webView == null) return;
    String top = String.format(Locale.ROOT, "%.2fpx", safeTopCss);
    String left = String.format(Locale.ROOT, "%.2fpx", safeLeftCss);
    String right = String.format(Locale.ROOT, "%.2fpx", safeRightCss);
    String corner = cornerGapCss < 0 ? "" : String.format(Locale.ROOT, "%.2fpx", cornerGapCss);
    // 空字符串会移除变量，样式回落到默认间距。
    webView.evaluateJavascript("document.documentElement.style.setProperty('--qn-safe-top'," + Json.quote(top) + ");"
      + "document.documentElement.style.setProperty('--qn-safe-left'," + Json.quote(left) + ");"
      + "document.documentElement.style.setProperty('--qn-safe-right'," + Json.quote(right) + ");"
      + "document.documentElement.style.setProperty('--qn-corner-gap'," + Json.quote(corner) + ")", null);
  }

  private void configureWebView(WebView view) {
    WebSettings settings = view.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setSupportZoom(false);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    settings.setAllowFileAccessFromFileURLs(false);
    settings.setAllowUniversalAccessFromFileURLs(false);
    // 只放行本地虚拟 HTTPS 资源；非本地请求由 shouldInterceptRequest 返回 403。
    // 不使用全局 blockNetworkLoads，避免某些 WebView 版本连本地拦截响应也一并拒绝。
    settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    settings.setSupportMultipleWindows(false);
    settings.setJavaScriptCanOpenWindowsAutomatically(false);
    settings.setGeolocationEnabled(false);
    settings.setSaveFormData(false);
    // 系统权限弹窗会耗掉点击手势，扫码的相机画面须能自行播放；页面只加载应用内资源。
    settings.setMediaPlaybackRequiresUserGesture(false);
    settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
    view.setWebChromeClient(new WebChromeClient() {
      @Override public void onPermissionRequest(PermissionRequest request) {
        // 只向本应用页面开放相机，且须先由 camera.request 取得系统权限；麦克风等一律拒绝。
        String[] resources = request.getResources();
        Uri origin = request.getOrigin();
        if (resources.length == 1 && PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0])
          && "https".equals(origin.getScheme()) && ORIGIN_HOST.equals(origin.getHost())
          && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
          request.grant(resources);
        } else {
          request.deny();
        }
      }
    });
    view.setWebViewClient(new WebViewClient() {
      @Override public boolean onRenderProcessGone(WebView current, RenderProcessGoneDetail detail) {
        if (current != webView) return true;
        launchGuard.rendererGone();
        if (current.getParent() instanceof ViewGroup) ((ViewGroup) current.getParent()).removeView(current);
        current.destroy();
        webView = null;
        if (bridge != null) bridge.close();
        bridge = null;
        if (!destroyed && !isFinishing()) {
          if (launchGuard.safeMode()) {
            new android.app.AlertDialog.Builder(MainActivity.this)
              .setMessage(R.string.launch_safe_renderer_gone)
              .setPositiveButton(R.string.launch_safe_retry, (dialog, action) -> recreate())
              .setNegativeButton(android.R.string.cancel, (dialog, action) -> finish())
              .setOnCancelListener(dialog -> finish())
              .show();
          } else recreate();
        }
        return true;
      }

      @Override public boolean shouldOverrideUrlLoading(WebView current, String url) {
        return overrideUrl(url);
      }

      @Override public boolean shouldOverrideUrlLoading(WebView current, WebResourceRequest request) {
        if (!request.isForMainFrame()) return true;
        return overrideUrl(request.getUrl().toString());
      }

      // 页面重新加载后旧页面的回调不会再执行，积压计数从零开始。
      @Override public void onPageStarted(WebView current, String url, android.graphics.Bitmap favicon) {
        if (current == webView) pendingDelivery.set(0);
      }

      // 每次页面加载后重新下发安全区尺寸，原生侧的 insets 回调可能早于页面就绪。
      @Override public void onPageCommitVisible(WebView current, String url) {
        if (current == webView) launchGuard.visible();
        pushSafeArea();
      }

      @Override public void onPageFinished(WebView current, String url) {
        pushSafeArea();
      }

      @Override public WebResourceResponse shouldInterceptRequest(WebView current, String url) {
        return interceptAsset(url, "GET");
      }

      @Override public WebResourceResponse shouldInterceptRequest(WebView current,
        WebResourceRequest request) {
        return interceptAsset(request.getUrl().toString(), request.getMethod());
      }
    });
  }

  private boolean overrideUrl(String url) {
    if (isInternalAssetUrl(url)) return false;
    Uri uri = Uri.parse(url);
    String scheme = uri.getScheme();
    if (scheme == null) return true;
    String lower = scheme.toLowerCase(Locale.ROOT);
    if ("https".equals(lower) && ORIGIN_HOST.equalsIgnoreCase(uri.getHost())) return true;
    if ("http".equals(lower) || "https".equals(lower)
      || "mailto".equals(lower) || "tel".equals(lower)) {
      try {
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(intent);
      } catch (ActivityNotFoundException ignored) {
        // 没有外部处理程序时保持在当前页面，不回退到 WebView 加载外网。
      }
    }
    return true;
  }

  private WebResourceResponse interceptAsset(String url, String method) {
    if (method != null && !"GET".equalsIgnoreCase(method)) return denied();
    if (!isInternalAssetUrl(url)) return denied();
    String relative;
    if (url.equals(ORIGIN + "/assets/web")) {
      relative = "";
    } else {
      relative = url.substring(ASSET_PREFIX.length());
    }
    int query = relative.indexOf('?');
    if (query >= 0) relative = relative.substring(0, query);
    int fragment = relative.indexOf('#');
    if (fragment >= 0) relative = relative.substring(0, fragment);
    relative = Uri.decode(relative);
    if (relative.isEmpty() || relative.endsWith("/")) relative += "index.html";
    if (!safeAssetPath(relative)) return denied();
    String assetPath = ASSET_ROOT + relative;
    String mime = mimeType(assetPath);
    try {
      InputStream stream = getAssets().open(assetPath);
      String encoding = isTextMime(mime) ? "UTF-8" : null;
      Map<String, String> headers = new HashMap<>();
      headers.put("Cache-Control", "no-cache");
      if ("text/html".equals(mime)) headers.put("Content-Security-Policy", CSP);
      return new WebResourceResponse(mime, encoding, 200, "OK", headers, stream);
    } catch (IOException ignored) {
      return denied();
    }
  }

  private static boolean isInternalAssetUrl(String url) {
    return url != null && (url.startsWith(ASSET_PREFIX) || url.equals(ORIGIN + "/assets/web"));
  }

  private static boolean safeAssetPath(String path) {
    if (path == null || path.isEmpty() || path.startsWith("/") || path.indexOf('\\') >= 0
      || path.indexOf(':') >= 0 || path.contains("..")) return false;
    String[] segments = path.split("/", -1);
    for (String segment : segments) {
      if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) return false;
      for (int i = 0; i < segment.length(); i++) {
        char ch = segment.charAt(i);
        if (ch < 0x20 || ch == 0x7f || ch == '*' || ch == '?' || ch == '"'
          || ch == '<' || ch == '>' || ch == '|') return false;
      }
    }
    return true;
  }

  private static String mimeType(String path) {
    String lower = path.toLowerCase(Locale.ROOT);
    if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
    if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
    if (lower.endsWith(".css")) return "text/css";
    if (lower.endsWith(".json") || lower.endsWith(".map")) return "application/json";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".gif")) return "image/gif";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".ico")) return "image/x-icon";
    if (lower.endsWith(".woff")) return "font/woff";
    if (lower.endsWith(".woff2")) return "font/woff2";
    if (lower.endsWith(".ttf")) return "font/ttf";
    if (lower.endsWith(".otf")) return "font/otf";
    if (lower.endsWith(".txt")) return "text/plain";
    if (lower.endsWith(".wasm")) return "application/wasm";
    if (lower.endsWith(".mp4")) return "video/mp4";
    if (lower.endsWith(".webm")) return "video/webm";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    return "application/octet-stream";
  }

  private static boolean isTextMime(String mime) {
    return mime.startsWith("text/") || "application/javascript".equals(mime)
      || "application/json".equals(mime) || "image/svg+xml".equals(mime);
  }

  private static WebResourceResponse denied() {
    return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
      Collections.<String, String>emptyMap(), new ByteArrayInputStream(new byte[0]));
  }
}
