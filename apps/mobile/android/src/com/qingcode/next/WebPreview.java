package com.qingcode.next;

import android.app.Activity;
import android.app.Dialog;
import android.content.SharedPreferences;
import android.net.Uri;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.function.Consumer;

/** 单独创建 WebView，绝不注册 QnNative。仅在主线程管理窗口，关窗即拆掉监听。 */
final class WebPreview {
  private Dialog current;
  private String active;

  void close(String id) {
    if (current != null && (id == null || id.equals(active))) current.dismiss();
  }

  void show(Activity activity, JSONObject params, Runnable dismissed) throws Exception {
    String id = params.getString("id");
    URL target = PinnedHttps.url(params, "/preview");
    String fp = NativeBridge.requireFingerprint(params);
    Uri source = Uri.parse(params.getString("address"));
    if (!"http".equals(source.getScheme()) || source.getHost() == null) throw new IllegalArgumentException();
    SharedPreferences prefs = activity.getSharedPreferences("web_preview", Activity.MODE_PRIVATE);
    String salt = prefs.getString("salt", null);
    if (salt == null) {
      salt = UUID.randomUUID().toString();
      prefs.edit().putString("salt", salt).apply();
    }
    String scope = salt + "/" + fp + "/" + params.getString("targetId") + "/" + source.getAuthority();
    String hostname = Fingerprints.sha256Hex(scope.getBytes(StandardCharsets.UTF_8)).substring(0, 32) + ".localhost";
    PreviewTunnel tunnel = new PreviewTunnel(target, PinnedHttps.previewFactory(target, fp), id, hostname);
    open(activity, id, source.getAuthority(), null, tunnel, ignored -> dismissed.run(), (page, dialog) -> {
      page.setWebViewClient(new WebViewClient() {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
          Uri url = request.getUrl();
          if (!request.isForMainFrame()) return false;
          if (!"http".equals(url.getScheme())) return true;
          if (tunnel.authority.equals(url.getAuthority())) return false;
          if (source.getAuthority().equals(url.getAuthority())) {
            view.loadUrl(url.buildUpon().encodedAuthority(tunnel.authority).build().toString());
          }
          return true;
        }
        @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
          dialog.dismiss();
          return true;
        }
      });
      page.loadUrl(source.buildUpon().encodedAuthority(tunnel.authority).build().toString());
    });
  }

  void showHtml(Activity activity, JSONObject params, Consumer<String> dismissed) throws Exception {
    String html = params.getString("html");
    open(activity, params.getString("id"), params.getString("title"), params, null, dismissed, (page, dialog) -> {
      // 独立的 about:blank 不共享应用来源。文档只使用已经内嵌的资源，禁止导航和网络加载。
      page.getSettings().setBlockNetworkLoads(true);
      page.setWebViewClient(new WebViewClient() {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
          Uri url = request.getUrl();
          return !("about:blank".equals(url.buildUpon().fragment(null).build().toString()) && url.getFragment() != null);
        }
        @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
          dialog.dismiss();
          return true;
        }
      });
      page.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    });
  }

  private interface LoadPage {
    void load(WebView page, Dialog dialog);
  }

  private void open(Activity activity, String id, String heading, JSONObject file, PreviewTunnel tunnel,
                    Consumer<String> dismissed, LoadPage load) {
    close(null);
    Dialog dialog = new Dialog(activity, R.style.QingCodeTheme);
    WebView page = new WebView(activity);
    String[] action = { "close" };
    dialog.setOnDismissListener(ignored -> {
      if (tunnel != null) tunnel.close();
      if (current == dialog) { current = null; active = null; }
      ((ViewGroup)page.getParent()).removeView(page);
      page.destroy();
      dismissed.accept(action[0]);
    });
    try {
      LinearLayout panel = new LinearLayout(activity);
      panel.setOrientation(LinearLayout.VERTICAL);
      panel.setFitsSystemWindows(true);
      LinearLayout bar = new LinearLayout(activity);
      bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
      TextView title = new TextView(activity);
      title.setText(heading);
      title.setSingleLine(true);
      title.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
      title.setPadding(24, 0, 0, 0);
      bar.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
      Button back = new Button(activity);
      if (file == null) {
        back.setText(NativeLocale.string(activity, R.string.preview_back));
        back.setOnClickListener(v -> { if (page.canGoBack()) page.goBack(); });
      } else {
        back.setText(file.optString("sourceLabel"));
        back.setOnClickListener(v -> { action[0] = "source"; dialog.dismiss(); });
      }
      bar.addView(back);
      Button reload = new Button(activity);
      reload.setText(NativeLocale.string(activity, R.string.preview_reload));
      reload.setOnClickListener(v -> { if (file == null) page.reload(); else load.load(page, dialog); });
      bar.addView(reload);
      Button done = new Button(activity);
      done.setText(NativeLocale.string(activity, R.string.preview_close));
      done.setOnClickListener(v -> dialog.dismiss());
      bar.addView(done);
      panel.addView(bar);
      if (file != null && !file.optString("notice").isEmpty()) {
        TextView notice = new TextView(activity);
        notice.setText(file.optString("notice"));
        panel.addView(notice);
      }
      panel.addView(page, new LinearLayout.LayoutParams(-1, 0, 1));
      page.getSettings().setJavaScriptEnabled(true);
      page.getSettings().setDomStorageEnabled(file == null);
      page.getSettings().setAllowFileAccess(false);
      page.getSettings().setAllowContentAccess(false);
      page.getSettings().setGeolocationEnabled(false);
      dialog.setContentView(panel);
      dialog.show();
      dialog.getWindow().setLayout(-1, -1);
      current = dialog;
      active = id;
      load.load(page, dialog);
    } catch (RuntimeException error) {
      if (tunnel != null) tunnel.close();
      dialog.dismiss();
      throw error;
    }
  }
}
