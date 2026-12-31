package com.qingcode.next;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.net.Uri;
import android.os.PersistableBundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;

import org.json.JSONException;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import javax.net.ssl.HttpsURLConnection;

public final class NativeBridge {
  public interface Callback {
    void send(String json);
    String takePairingLink();
    boolean canShowSystemUi();
    String networkState();
    boolean launchSafeMode();
    void openNormalLaunch();
    boolean canReadShares();
    boolean backgroundConnectionEnabled();
    void setBackgroundConnectionEnabled(boolean enabled);
    void setDesktopConnectionActive(boolean active);
    void refreshLanguage();
    boolean keepScreenOn();
    void setKeepScreenOn(boolean enabled);
    /** background 为页面底色；旧页面不传时为 null，按明暗取默认底色。 */
    void setSystemBars(boolean light, Integer background);
    /** 已交给 WebView 但页面尚未执行完的回调字符长度，用于发现页面跟不上事件流。 */
    long pendingDeliveryChars();
  }

  private static final ThreadFactory THREAD_FACTORY = new ThreadFactory() {
    private final ThreadFactory delegate = Executors.defaultThreadFactory();
    private final AtomicInteger sequence = new AtomicInteger();

    @Override public Thread newThread(Runnable runnable) {
      Thread thread = delegate.newThread(runnable);
      thread.setName("qn-native-" + sequence.incrementAndGet());
      thread.setDaemon(true);
      return thread;
    }
  };

  // 同一对话的提醒与撤下必须按发起顺序执行，不能让慢的 show 覆盖稍后的 cancel。
  private static final ExecutorService NOTIFICATION_EXECUTOR = Executors.newSingleThreadExecutor(THREAD_FACTORY);
  // 按请求顺序读写同一份 Hub 登录，即使 WebView 在请求过程中重建也保持顺序。
  private static final ExecutorService HUB_EXECUTOR = Executors.newSingleThreadExecutor(THREAD_FACTORY);
  // 账户密钥的生成、删除和签名要按顺序执行；逐条验签名单时也不必为每条开一个线程。
  private static final ExecutorService ACCOUNT_KEY_EXECUTOR = Executors.newSingleThreadExecutor(THREAD_FACTORY);

  private final Activity activity;
  private final WebPreview preview = new WebPreview();
  private final Context appContext;
  private final Callback callback;
  private final ActivityRequests activityRequests;
  private final NativeInputs inputs;
  private final ShareInbox shares;
  private final ProjectDownloads downloads;
  private final AppUpdates updates;
  private final SecureStorage storage;
  private final String storageError;
  private final NativeHub hub;
  private final ExecutorService executor;
  private final ScheduledExecutorService watchdog;
  private final ConcurrentHashMap<String, EventStream> streams = new ConcurrentHashMap<>();
  private final AtomicLong streamSequence = new AtomicLong();
  private final AtomicLong eventGeneration = new AtomicLong();
  private final AtomicReference<EventDial> eventDial = new AtomicReference<>();
  private final AtomicBoolean closed = new AtomicBoolean(false);
  private volatile boolean eventsEnabled = true;
  // 每次接入都有新编号，回放只写入当前页面流；后台保活服务无编号。
  private final String eventClientPrefix = newEventClientId();
  private volatile String eventClient;
  // 切换电脑后原来的流会保留片刻，请求须带上所连电脑那条流的编号。键为证书指纹和令牌。
  private final ConcurrentHashMap<String, String> eventClients = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, DesktopConnectionService.Endpoint> streamEndpoints = new ConcurrentHashMap<>();
  // 页面执行积压超过上限的流：之后的帧全部丢弃并断开，由页面按游标回放补齐，避免越过缺口推进游标。
  private final java.util.Set<String> overflowedStreams = ConcurrentHashMap.newKeySet();
  private static final long MAX_PENDING_DELIVERY_CHARS = 24L * 1024 * 1024;

  private static final class EventDial {
    final long generation;
    final String attempt;
    volatile HttpsURLConnection connection;

    EventDial(long generation, String attempt) {
      this.generation = generation;
      this.attempt = attempt;
    }
  }

  private final EventStream.Sink streamSink = new EventStream.Sink() {
    @Override public void event(String stream, JSONObject event) {
      if (backlogged(stream)) return;
      deliver("{\"stream\":" + Json.quote(stream) + ",\"event\":" + Json.stringify(event) + "}");
    }
    @Override public void events(String stream, JSONArray events) {
      if (backlogged(stream)) return;
      deliver("{\"stream\":" + Json.quote(stream) + ",\"events\":" + Json.stringify(events) + "}");
    }

    @Override public void closed(String stream, String error, String reason) {
      streams.remove(stream);
      boolean overflowed = overflowedStreams.remove(stream);
      if (overflowed && error == null) error = "页面处理事件积压，已断开重连";
      deliver("{\"stream\":" + Json.quote(stream) + ",\"closed\":true,\"error\":"
        + (error == null ? "null" : Json.quote(error)) + ",\"reason\":" + Json.quote(reason) + "}");
    }
  };

  NativeBridge(Activity activity, Callback callback, ShareInbox shares) {
    this.activity = activity;
    this.appContext = activity.getApplicationContext();
    this.callback = callback;
    this.shares = shares;
    this.activityRequests = new ActivityRequests(activity, callback::canShowSystemUi);
    this.inputs = new NativeInputs(appContext, activityRequests);
    this.downloads = new ProjectDownloads(appContext, activityRequests);
    this.updates = new AppUpdates(activity, activityRequests);
    SecureStorage created = null;
    String error = null;
    try {
      created = new SecureStorage(appContext);
    } catch (Exception ignored) {
      error = "本地加密存储不可用，请重新配对";
    }
    this.storage = created;
    this.storageError = error;
    this.hub = created == null ? null : new NativeHub(created);
    this.executor = Executors.newCachedThreadPool(THREAD_FACTORY);
    this.watchdog = Executors.newSingleThreadScheduledExecutor(THREAD_FACTORY);
    this.watchdog.scheduleAtFixedRate(new Runnable() {
      @Override public void run() {
        try {
          long now = System.currentTimeMillis();
          for (EventStream stream : streams.values()) stream.checkIdle(now);
          AppUpdates.releaseExpired();
        } catch (RuntimeException ignored) {
          // 单个流异常不能让定时看门狗退出。
        }
      }
    }, 5, 5, TimeUnit.SECONDS);
  }

  @JavascriptInterface
  public String request(String json) {
    Object id = JSONObject.NULL;
    JSONObject request;
    try {
      if (json == null) throw new JSONException("empty request");
      request = new JSONObject(json);
      id = normalizeId(request.opt("id"));
    } catch (JSONException error) {
      return ack(id, false, "请求格式错误");
    }
    if (closed.get()) {
      replyFailure(id, "internal", "应用已关闭");
      return ack(id, false, "应用已关闭");
    }

    final Object requestId = id;
    final String method = request.optString("method", "");
    JSONObject params;
    try {
      params = coerceParams(request.opt("params"), method);
    } catch (BridgeException error) {
      replyFailure(requestId, error.code, error.getMessage());
      return ack(requestId, false, error.getMessage());
    }
    final JSONObject finalParams = params;
    if ("preview.show".equals(method) || "preview.html".equals(method) || "preview.close".equals(method)) {
      activity.runOnUiThread(() -> {
        try {
          if ("preview.close".equals(method)) {
            preview.close(finalParams.getString("id"));
            replySuccess(requestId, true);
          } else if (closed.get() || !callback.canShowSystemUi()) {
            replyFailure(requestId, "preview", "Preview unavailable");
          } else if ("preview.html".equals(method)) {
            preview.showHtml(activity, finalParams, action -> replySuccess(requestId, action));
          } else {
            preview.show(activity, finalParams, () -> replySuccess(requestId, true));
          }
        } catch (Exception error) {
          replyGenericFailure(requestId, error);
        }
      });
      return ack(requestId, true, null);
    }
    final EventDial dial = "events.open".equals(method) ? beginEventDial(params.optString("attempt", "")) : null;
    // 与拨号登记一样同步执行，保证先后顺序与页面调用一致。
    final boolean resumed = "events.resume".equals(method) && resumeEvents(params.optString("stream", ""));
    final ExecutorService target = method.startsWith("notifications.") ? NOTIFICATION_EXECUTOR
      : method.startsWith("hub.") ? HUB_EXECUTOR
      : method.startsWith("account.") && !"account.request".equals(method) ? ACCOUNT_KEY_EXECUTOR : executor;
    try {
      target.execute(new Runnable() {
        @Override public void run() {
          try {
            if (dial != null) openEvents(requestId, finalParams, dial);
            else if ("events.resume".equals(method)) replySuccess(requestId, resumed);
            else replySuccess(requestId, dispatch(method, finalParams));
          } catch (BridgeException error) {
            replyFailure(requestId, error.code, error.getMessage());
          } catch (Exception error) {
            replyGenericFailure(requestId, error);
          }
        }
      });
    } catch (RejectedExecutionException error) {
      if (dial != null) eventDial.compareAndSet(dial, null);
      replyFailure(requestId, "internal", "应用已关闭");
      return ack(requestId, false, "应用已关闭");
    }
    return ack(requestId, true, null);
  }

  @JavascriptInterface
  public int notificationVersion() {
    return 4;
  }

  @JavascriptInterface
  public boolean launchSafeMode() {
    return callback.launchSafeMode();
  }

  @JavascriptInterface
  public int shareVersion() { return 1; }

  @JavascriptInterface
  public boolean systemLight() {
    return (appContext.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
      != Configuration.UI_MODE_NIGHT_YES;
  }

  @JavascriptInterface
  public void setLaunchTheme(String theme, boolean followSystemDark) {
    if (!closed.get()) LaunchTheme.save(appContext, theme, followSystemDark);
  }

  @JavascriptInterface
  public String networkState() {
    return callback.networkState();
  }

  /** 同步保存界面语言偏好；取值不是 system / zh / en 时忽略。 */
  @JavascriptInterface
  public void setLocale(String preference) {
    if (closed.get() || !LanguageRules.validPreference(preference)) return;
    NativeLocale.save(appContext, preference);
    callback.refreshLanguage();
  }

  void close() {
    if (!closed.compareAndSet(false, true)) return;
    DesktopConnectionService.clearEndpoint(this);
    abortLatestDial();
    activity.runOnUiThread(() -> preview.close(null));
    activityRequests.close();
    for (EventStream stream : streams.values()) stream.stop(null, false);
    streams.clear();
    executor.shutdownNow();
    watchdog.shutdownNow();
  }

  private boolean backlogged(String id) {
    if (overflowedStreams.contains(id)) return true;
    if (callback.pendingDeliveryChars() <= MAX_PENDING_DELIVERY_CHARS) return false;
    overflowedStreams.add(id);
    EventStream stream = streams.get(id);
    if (stream != null) {
      try {
        // 关闭会回调本流的 closed，不能在持有事件流锁的读线程里同步执行。
        executor.execute(() -> stream.stop(null, true));
      } catch (RejectedExecutionException ignored) { }
    }
    return true;
  }

  private static String newEventClientId() {
    byte[] bytes = new byte[12];
    new java.security.SecureRandom().nextBytes(bytes);
    StringBuilder id = new StringBuilder("android-");
    for (byte value : bytes) id.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
    return id.toString();
  }

  void setEventsEnabled(boolean enabled) {
    eventsEnabled = enabled;
    if (!enabled) restartEvents();
  }

  void restartEvents() {
    eventGeneration.incrementAndGet();
    abortLatestDial();
    DesktopConnectionService.bridgeInterrupted(this);
    for (EventStream stream : streams.values()) {
      try {
        executor.execute(() -> stream.stop(null, true));
      } catch (RejectedExecutionException ignored) { }
    }
  }

  void onActivityResult(int requestCode, int resultCode, Intent data) {
    activityRequests.receive(requestCode, resultCode, data);
  }

  void onRequestPermissionsResult(int requestCode) {
    activityRequests.receive(requestCode, Activity.RESULT_CANCELED, null);
  }

  /** 页面用 getUserMedia 扫码前先取得系统相机权限，被拒绝时能说明原因。 */
  private JSONObject requestCamera() throws Exception {
    if (!appContext.getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
      throw new BridgeException("camera_unavailable", "这台设备没有可用的相机，请粘贴电脑端复制的连接信息");
    }
    if (!cameraAllowed()) activityRequests.requestPermission(Manifest.permission.CAMERA);
    if (!cameraAllowed()) {
      throw new BridgeException("camera_denied", "没有相机权限。请在系统设置中允许 QingCode 使用相机，或粘贴电脑端复制的连接信息");
    }
    return new JSONObject().put("granted", true);
  }

  private boolean cameraAllowed() {
    return appContext.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
  }

  private Object dispatch(String method, JSONObject params) throws Exception {
    if ("probe".equals(method)) {
      return PinnedHttps.probe(PinnedHttps.url(params, "/probe"),
        params.has("fp") ? requireFingerprint(params) : null, params.optBoolean("measure", false));
    }
    if ("pair".equals(method)) return pair(params);
    if ("camera.request".equals(method)) return requestCamera();
    if ("pair.pending".equals(method)) {
      String link = callback.takePairingLink();
      return link == null ? JSONObject.NULL : link;
    }
    if ("rpc".equals(method)) return rpc(params);
    if ("events.cancelOpen".equals(method)) {
      String attempt = params.optString("attempt", "");
      EventDial dial = eventDial.get();
      if (!attempt.isEmpty() && dial != null && attempt.equals(dial.attempt) && eventDial.compareAndSet(dial, null)) {
        disconnectDial(dial);
      }
      return true;
    }
    if ("events.close".equals(method)) return closeEvents(params);
    if ("background.get".equals(method)) return callback.backgroundConnectionEnabled();
    if ("background.set".equals(method) || "background.connection".equals(method)) {
      boolean setting = "background.set".equals(method);
      Object value = params.opt(setting ? "enabled" : "active");
      if (!(value instanceof Boolean)) throw new BridgeException("bad_request", "后台连接设置无效");
      if (setting) callback.setBackgroundConnectionEnabled((Boolean) value);
      else {
        if (!(Boolean) value) DesktopConnectionService.clearEndpoint(this);
        // 暂停常驻服务时保留当前事件流端点，重新开启后仍可接管断线恢复。
        callback.setDesktopConnectionActive((Boolean) value && params.optBoolean("enabled", true));
      }
      return value;
    }
    if ("battery.status".equals(method)) return batteryStatus();
    if ("battery.request".equals(method)) return requestBatteryExemption();
    if ("notifications.request".equals(method)) {
      requestNotifications(true);
      return true;
    }
    if ("notifications.settings".equals(method)) {
      String channel = "connection".equals(params.optString("channel"))
        ? DesktopConnectionService.ensureChannel(appContext) : CHAT_CHANNEL;
      return openNotificationSettings(channel);
    }
    if ("notifications.allowed".equals(method)) return chatNotificationsAllowed();
    if ("notifications.show".equals(method)) return showChatNotification(params, requireString(params, "body"));
    if ("notifications.pending".equals(method)) return ChatNotificationActivity.take(appContext);
    if ("notifications.cancel".equals(method)) {
      NotificationManager manager = appContext.getSystemService(NotificationManager.class);
      boolean all = params.optBoolean("all");
      String category = params.optString("category");
      if (!all && "reminder".equals(category)) {
        manager.cancel(CHAT_CHANNEL, REMINDER_ID);
      } else if (all || !category.isEmpty()) {
        for (android.service.notification.StatusBarNotification entry : manager.getActiveNotifications()) {
          Notification notification = entry.getNotification();
          if (CHAT_CHANNEL.equals(notification.getChannelId()) &&
              (all || category.equals(notification.extras.getString(CHAT_CATEGORY)))) {
            manager.cancel(entry.getTag(), entry.getId());
          }
        }
      } else manager.cancel(ChatNotificationActivity.tag(params.getJSONObject("address")), 1);
      return true;
    }
    if ("notifications.activity".equals(method)) {
      DesktopConnectionService.updateActivity(params.optInt("running"), params.optInt("pending"), params.optJSONObject("address"));
      return true;
    }
    if ("screen.get".equals(method)) return callback.keepScreenOn();
    if ("screen.set".equals(method)) {
      Object enabled = params.opt("enabled");
      if (!(enabled instanceof Boolean)) throw new BridgeException("bad_request", "屏幕常亮设置无效");
      callback.setKeepScreenOn((Boolean) enabled);
      return enabled;
    }
    if ("appearance.systemTheme".equals(method)) return systemLight();
    if ("appearance.systemBars".equals(method)) {
      Object light = params.opt("light");
      if (!(light instanceof Boolean)) throw new BridgeException("bad_request", "系统栏外观设置无效");
      Object background = params.opt("background");
      boolean hasBackground = background instanceof String && ((String) background).matches("#[0-9a-fA-F]{6}");
      callback.setSystemBars((Boolean) light,
        hasBackground ? 0xFF000000 | Integer.parseInt(((String) background).substring(1), 16) : null);
      return light;
    }
    if ("launch.openNormally".equals(method)) {
      callback.openNormalLaunch();
      return true;
    }
    if ("share.list".equals(method) || "share.read".equals(method) || "share.remove".equals(method)) {
      if (!callback.canReadShares()) throw new BridgeException("background", "请解锁后处理分享");
      if ("share.list".equals(method)) return shares.summaries();
      String id = params.optString("id");
      if ("share.remove".equals(method)) return shares.remove(id);
      JSONObject item = shares.pending(id);
      if (!callback.canReadShares()) throw new BridgeException("background", "请解锁后处理分享");
      return item == null ? JSONObject.NULL : item;
    }
    if ("clipboard.read".equals(method)) return readClipboard();
    if ("clipboard.write".equals(method)) return writeClipboard(params);
    if ("table.saveCsv".equals(method)) return saveTableCsv(params);
    if ("image.save".equals(method)) {
      String mime = params.optString("mime");
      byte[] bytes = NativeFileRules.decodePreviewImage(params.optString("base64"), mime);
      return saveDocument(NativeFileRules.fileName(params.optString("name"), "image"), mime, bytes);
    }
    if ("images.pick".equals(method)) return inputs.pickImages(params);
    if ("keyboard.show".equals(method)) return showKeyboard();
    if ("download.start".equals(method)) {
      Object result = downloads.start(params);
      if (result != JSONObject.NULL) requestNotifications(false);
      return result;
    }
    if ("download.status".equals(method)) return downloads.status(params);
    if ("download.cancel".equals(method)) return downloads.cancel(params);
    if ("updates.status".equals(method)) return updates.status();
    if ("updates.releaseMetadata".equals(method)) return updates.releaseMetadata(params);
    if ("updates.releaseDownload".equals(method)) {
      Object result = AppUpdateDownloadService.enqueue(appContext, params);
      requestNotifications(false);
      return result;
    }
    if ("updates.progress".equals(method)) return AppUpdateDownloadService.status();
    if ("updates.cancel".equals(method)) return AppUpdateDownloadService.cancel();
    if ("updates.install".equals(method)) return updates.install(params);
    if ("storage.get".equals(method)) return storageGet(params);
    if ("storage.set".equals(method)) return storageSet(params);
    if (method.startsWith("hub.")) return dispatchHub(method, params);
    if (method.startsWith("account.")) return dispatchAccount(method, params);
    throw new BridgeException("unsupported", "不支持的原生方法");
  }

  private JSONObject dispatchHub(String method, JSONObject params) throws Exception {
    if (hub == null) throw new BridgeException("storage", "无法从系统凭据存储读取已保存的 Hub 登录信息。");
    switch (method) {
      case "hub.certificate": return NativeHub.trustedCertificate(params.optString("host"), params.optInt("port"));
      case "hub.login": return hub.login(params.opt("code"));
      case "hub.status": return hub.status();
      case "hub.logout": return hub.logout();
      case "hub.devices": return hub.devices();
      case "hub.revoke": return hub.revoke(params.opt("id"));
      case "hub.proof": return hub.proof(params.opt("data"));
      default: throw new BridgeException("unsupported", "不支持的原生方法");
    }
  }

  private Object dispatchAccount(String method, JSONObject params) throws Exception {
    switch (method) {
      case "account.identity": return NativeAccount.identity();
      case "account.sign": return NativeAccount.sign(params);
      case "account.verify": return NativeAccount.verify(params);
      case "account.request": return NativeAccount.request(params);
      case "account.reset": return NativeAccount.reset();
      default: throw new BridgeException("unsupported", "不支持的原生方法");
    }
  }

  /**
   * 页面已把焦点放进输入框后弹出输入法。WebView 里没有用户手势的 focus() 不会弹出键盘，
   * 例如选完图片、上传结束后回到终端草稿框。
   */
  private boolean showKeyboard() {
    activity.runOnUiThread(() -> {
      View view = activity.getCurrentFocus();
      if (view == null) return;
      InputMethodManager manager = (InputMethodManager) activity.getSystemService(Context.INPUT_METHOD_SERVICE);
      if (manager != null) manager.showSoftInput(view, InputMethodManager.SHOW_IMPLICIT);
    });
    return true;
  }

  private static final String CHAT_CHANNEL = "chat_notifications";
  private static final String CHAT_CATEGORY = "com.qingcode.next.chatCategory";
  private static final int REMINDER_ID = -1;
  private static final AtomicInteger chatNotificationId = new AtomicInteger();

  private boolean chatNotificationsAllowed() {
    NotificationManager manager = appContext.getSystemService(NotificationManager.class);
    if (!manager.areNotificationsEnabled()) return false;
    NotificationChannel channel = manager.getNotificationChannel(CHAT_CHANNEL);
    return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
  }

  private boolean showChatNotification(JSONObject params, String body) {
    if (body.length() > 160 || !chatNotificationsAllowed()) return false;
    NotificationManager manager = appContext.getSystemService(NotificationManager.class);
    manager.createNotificationChannel(new NotificationChannel(CHAT_CHANNEL,
      NativeLocale.string(appContext, R.string.chat_notification_channel), NotificationManager.IMPORTANCE_HIGH));
    JSONObject address = params.optJSONObject("address");
    PendingIntent openApp = ChatNotificationActivity.open(appContext, address);
    Notification.Builder builder = new Notification.Builder(appContext, CHAT_CHANNEL)
      .setSmallIcon(R.drawable.ic_connection_notification)
      .setContentTitle(NativeLocale.string(appContext, R.string.app_name))
      .setContentText(body)
      .setContentIntent(openApp)
      .setAutoCancel(true);
    String category = params.optString("category");
    builder.getExtras().putString(CHAT_CATEGORY, category);
    ChatNotificationActivity.actions(appContext, builder, address, params);
    if (address == null && "test".equals(category)) {
      manager.notify(CHAT_CHANNEL, 0, builder.setTimeoutAfter(60_000).build());
    } else if (address == null && "reminder".equals(category)) {
      // 同一批后台提醒共用一条通知，具体内容在应用内逐条展示。
      manager.notify(CHAT_CHANNEL, REMINDER_ID, builder.setOnlyAlertOnce(true).build());
    } else if (address == null) manager.notify(CHAT_CHANNEL, chatNotificationId.incrementAndGet(), builder.build());
    // 相同对话沿用同一标签，审批、提问和结果互相替换。角标样式由桌面决定。
    else manager.notify(ChatNotificationActivity.tag(address), 1, builder.setNumber(1).build());
    return true;
  }

  private void requestNotifications(boolean userInitiated) {
    if (Build.VERSION.SDK_INT < 33) return;
    activity.runOnUiThread(() -> {
      if (!callback.canShowSystemUi() ||
        activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
      var preferences = activity.getSharedPreferences("app_preferences", Context.MODE_PRIVATE);
      if (!userInitiated && preferences.getBoolean("download_notifications_requested", false)) return;
      preferences.edit().putBoolean("download_notifications_requested", true).apply();
      // 下载只自动申请一次，用户主动打开对话通知时可再次申请。
      activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 322);
    });
  }

  private Object pair(JSONObject params) throws Exception {
    String fingerprint = requireFingerprint(params);
    URL target = PinnedHttps.url(params, "/pair");
    String code = params.optString("code", "");
    if (code.isEmpty()) throw new BridgeException("bad_request", "缺少配对密码");
    String deviceName = params.optString("deviceName", "").trim();
    if (deviceName.isEmpty()) deviceName = DeviceName.get();
    JSONObject body = new JSONObject();
    body.put("code", code);
    body.put("deviceName", deviceName);
    Object response = PinnedHttps.exchangeJson(target, fingerprint, null, body);
    if (!(response instanceof JSONObject)) {
      throw new BridgeException("protocol", "配对响应格式不正确");
    }
    JSONObject data = (JSONObject) response;
    String token = data.optString("token", "").trim();
    if (token.isEmpty()) throw new BridgeException("protocol", "电脑未返回配对令牌");
    String desktopName = data.optString("desktopName", "");
    if (desktopName.isEmpty()) desktopName = data.optString("name", "");
    JSONObject result = new JSONObject();
    result.put("token", token);
    result.put("desktopName", desktopName);
    return result;
  }

  private Object rpc(JSONObject params) throws Exception {
    String fingerprint = requireFingerprint(params);
    String token = requireToken(params);
    String rpcMethod = requireString(params, "method");
    URL target = PinnedHttps.url(params, "/rpc");
    Object inner = params.has("params") ? params.opt("params") : new JSONObject();
    if (inner == null || inner == JSONObject.NULL) inner = new JSONObject();
    JSONObject body = new JSONObject();
    body.put("method", rpcMethod);
    body.put("params", inner);
    // Claude 适配会在部分 RPC 上带 agent，顶层与 params 内都保留以便网关透传。
    Object agent = params.opt("agent");
    if ((agent == null || agent == JSONObject.NULL) && inner instanceof JSONObject) {
      agent = ((JSONObject) inner).opt("agent");
    }
    if (agent != null && agent != JSONObject.NULL) body.put("agent", agent);
    String client = eventClients.get(eventClientKey(fingerprint, token));
    return PinnedHttps.exchangeJson(target, fingerprint, token, body, client == null ? eventClient : client);
  }

  private synchronized EventDial beginEventDial(String attempt) {
    EventDial dial = new EventDial(eventGeneration.get(), attempt);
    disconnectDial(eventDial.getAndSet(dial));
    return dial;
  }

  private static String eventClientKey(String fingerprint, String token) {
    return fingerprint + "\n" + token;
  }

  /** 切回仍开着的流：作废未完成的拨号，后台保活也改回这台电脑。 */
  private synchronized boolean resumeEvents(String id) {
    DesktopConnectionService.Endpoint source = streamEndpoints.get(id);
    if (source == null || !streams.containsKey(id)) return false;
    abortLatestDial();
    DesktopConnectionService.bridgeResumed(source);
    return true;
  }

  private void abortLatestDial() {
    disconnectDial(eventDial.getAndSet(null));
  }

  private void disconnectDial(EventDial dial) {
    HttpsURLConnection connection = dial == null ? null : dial.connection;
    if (connection == null) return;
    try {
      executor.execute(() -> {
        try {
          connection.disconnect();
        } catch (RuntimeException ignored) { }
      });
    } catch (RejectedExecutionException ignored) { }
  }

  private void checkEventDial(EventDial dial) throws BridgeException {
    if (closed.get() || !eventsEnabled || eventDial.get() != dial || dial.generation != eventGeneration.get()) {
      throw new BridgeException("network", "事件流已断开");
    }
  }

  private synchronized DesktopConnectionService.Endpoint startEventDial(EventDial dial, URL target, String fingerprint, String token)
    throws BridgeException {
    checkEventDial(dial);
    return DesktopConnectionService.bridgeOpening(this, target, fingerprint, token);
  }

  private synchronized boolean acceptEventDial(EventDial dial, String clientId) {
    if (!eventDial.compareAndSet(dial, null) || closed.get() || !eventsEnabled || dial.generation != eventGeneration.get()) {
      return false;
    }
    eventClient = clientId;
    return true;
  }

  private void openEvents(Object requestId, JSONObject params, EventDial dial) throws Exception {
    DesktopConnectionService.Endpoint source = null;
    HttpsURLConnection connection = null;
    String id = "s" + streamSequence.incrementAndGet();
    String clientKey = null;
    try {
      checkEventDial(dial);
      String fingerprint = requireFingerprint(params);
      String token = requireToken(params);
      URL target = PinnedHttps.url(params, "/events");
      source = startEventDial(dial, target, fingerprint, token);
      String clientId = eventClientPrefix + "-" + id;
      connection = PinnedHttps.prepareEvents(target, fingerprint, token, clientId);
      dial.connection = connection;
      checkEventDial(dial);
      PinnedHttps.connectEvents(connection, target, fingerprint);
      String route = connection.getHeaderField("X-QingCode-Link-Route");
      checkEventDial(dial);
      EventStream stream = new EventStream(id, connection, streamSink, watchdog);
      streams.put(id, stream);
      // 接入完成后由 EventStream 负责关闭，拨号取消只负责握手阶段。
      connection = null;
      if (!acceptEventDial(dial, clientId)) {
        streams.remove(id);
        stream.stop(null, false);
        throw new BridgeException("network", "事件流已断开");
      }
      clientKey = eventClientKey(fingerprint, token);
      eventClients.put(clientKey, clientId);
      streamEndpoints.put(id, source);
      // 用同一工作线程先投递编号，WebView 才能识别紧随其后的首帧或断开回调。
      if (params.optBoolean("linkRoute") && ("lan".equals(route) || "hub".equals(route))) {
        replySuccess(requestId, new JSONObject().put("stream", id).put("route", route));
      } else replySuccess(requestId, id);
      stream.run();
    } finally {
      eventDial.compareAndSet(dial, null);
      streamEndpoints.remove(id);
      if (clientKey != null) eventClients.remove(clientKey, eventClientPrefix + "-" + id);
      if (source != null) DesktopConnectionService.bridgeClosed(source);
      if (connection != null) connection.disconnect();
    }
  }

  private Object closeEvents(JSONObject params) throws Exception {
    String id = streamId(params.opt("stream"));
    EventStream stream = streams.get(id);
    if (stream != null) stream.stop(null, true);
    JSONObject result = new JSONObject();
    result.put("closed", true);
    return result;
  }

  private JSONObject batteryStatus() throws JSONException {
    PowerManager power = appContext.getSystemService(PowerManager.class);
    JSONObject result = new JSONObject();
    result.put("ignoring", power != null && power.isIgnoringBatteryOptimizations(appContext.getPackageName()));
    return result;
  }

  /** 打开系统的电池优化豁免页；不同厂商可能缺少直达页，依次退到列表页和应用详情页。 */
  private JSONObject requestBatteryExemption() throws Exception {
    final Uri packageUri = Uri.parse("package:" + appContext.getPackageName());
    return openSystemSettings("系统未提供电池优化设置",
      new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri),
      new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
      new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri));
  }

  private JSONObject openNotificationSettings(String channelId) throws Exception {
    String name = appContext.getPackageName();
    NotificationManager manager = appContext.getSystemService(NotificationManager.class);
    Intent app = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, name);
    Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + name));
    // 总权限被拒时，单独打开渠道页无法恢复通知。
    if (!manager.areNotificationsEnabled() || manager.getNotificationChannel(channelId) == null) {
      return openSystemSettings("系统未提供通知设置", app, details);
    }
    Intent channel = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, name).putExtra(Settings.EXTRA_CHANNEL_ID, channelId);
    return openSystemSettings("系统未提供通知设置", channel, app, details);
  }

  private JSONObject openSystemSettings(String unavailable, Intent... candidates) throws Exception {
    final AtomicBoolean opened = new AtomicBoolean(false);
    final AtomicBoolean foreground = new AtomicBoolean(true);
    final CountDownLatch latch = new CountDownLatch(1);
    try {
      activity.runOnUiThread(() -> {
        try {
          if (!callback.canShowSystemUi()) {
            foreground.set(false);
            return;
          }
          for (Intent intent : candidates) {
            try {
              activity.startActivity(intent);
              opened.set(true);
              return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
              // 当前系统没有这个设置页，换下一个入口。
            }
          }
        } finally {
          latch.countDown();
        }
      });
    } catch (RuntimeException error) {
      throw new BridgeException("internal", "应用已关闭");
    }
    try {
      if (!latch.await(3, TimeUnit.SECONDS)) throw new BridgeException("timeout", "打开系统设置超时");
    } catch (InterruptedException error) {
      Thread.currentThread().interrupt();
      throw new BridgeException("internal", "打开系统设置被中断");
    }
    if (!foreground.get()) throw new BridgeException("background", "请在应用前台打开系统设置");
    if (!opened.get()) throw new BridgeException("unsupported", unavailable);
    return new JSONObject().put("opened", true);
  }

  private String readClipboard() throws BridgeException {
    return clipboardOnUi(() -> {
      ClipboardManager clipboard = (ClipboardManager) appContext.getSystemService(Context.CLIPBOARD_SERVICE);
      if (clipboard == null || !clipboard.hasPrimaryClip()) return "";
      ClipData clip = clipboard.getPrimaryClip();
      if (clip == null || clip.getItemCount() == 0) return "";
      CharSequence sequence = clip.getItemAt(0).getText();
      return sequence == null ? "" : sequence.toString();
    });
  }

  private JSONObject writeClipboard(JSONObject params) throws Exception {
    Object raw = params.opt("text");
    if (!(raw instanceof String) || ((String) raw).length() > 256 * 1024) {
      throw new BridgeException("bad_request", "剪贴板文本过长或格式不正确");
    }
    return clipboardOnUi(() -> {
      ClipboardManager clipboard = (ClipboardManager) appContext.getSystemService(Context.CLIPBOARD_SERVICE);
      if (clipboard == null) throw new BridgeException("clipboard", "系统剪贴板不可用");
      ClipData clip = ClipData.newPlainText("QingCode", (String) raw);
      PersistableBundle extras = new PersistableBundle();
      extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
      clip.getDescription().setExtras(extras);
      clipboard.setPrimaryClip(clip);
      return new JSONObject().put("ok", true).put("systemFeedback", Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU);
    });
  }

  private boolean saveTableCsv(JSONObject params) throws Exception {
    Object raw = params.opt("csv");
    if (!(raw instanceof String csv) || csv.length() > 16 * 1024 * 1024) {
      throw new BridgeException("bad_request", "表格内容过长或格式不正确");
    }
    return saveDocument("table.csv", "text/csv", csv.getBytes(StandardCharsets.UTF_8));
  }

  private boolean saveDocument(String name, String mime, byte[] bytes) throws Exception {
    Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
      .setType(mime)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .putExtra(Intent.EXTRA_TITLE, name);
    Intent result = activityRequests.choose(intent, "download", "当前设备无法打开系统文件保存界面");
    if (result == null) return false;
    Uri destination = result.getData();
    if (destination == null || !ContentResolver.SCHEME_CONTENT.equals(destination.getScheme())) {
      throw new BridgeException("download", "系统未返回可写入的位置");
    }
    try (OutputStream output = appContext.getContentResolver().openOutputStream(destination, "wt")) {
      if (output == null) throw new IOException();
      output.write(bytes);
    } catch (IOException | RuntimeException error) {
      ProjectDownloads.deleteDocument(appContext, destination);
      throw new BridgeException("download", "下载失败");
    }
    return true;
  }

  private <T> T clipboardOnUi(Callable<T> operation) throws BridgeException {
    final AtomicReference<T> value = new AtomicReference<>();
    final AtomicReference<Exception> failure = new AtomicReference<>();
    final CountDownLatch latch = new CountDownLatch(1);
    try {
      activity.runOnUiThread(new Runnable() {
        @Override public void run() {
          try {
            if (!callback.canShowSystemUi()) throw new BridgeException("clipboard", "请在应用前台使用剪贴板");
            value.set(operation.call());
          } catch (Exception error) {
            failure.set(error);
          } finally {
            latch.countDown();
          }
        }
      });
    } catch (RuntimeException error) {
      throw new BridgeException("clipboard", "应用已关闭，无法访问剪贴板");
    }
    try {
      if (!latch.await(3, TimeUnit.SECONDS)) {
        throw new BridgeException("clipboard", "访问剪贴板超时");
      }
    } catch (InterruptedException error) {
      Thread.currentThread().interrupt();
      throw new BridgeException("clipboard", "访问剪贴板被中断");
    }
    if (failure.get() != null) {
      throw new BridgeException("clipboard", "无法访问剪贴板，请在前台重试");
    }
    return value.get();
  }

  private Object storageGet(JSONObject params) throws Exception {
    if (storage == null) throw new BridgeException("storage", storageError);
    String key = requireKey(params);
    String value = storage.get(key);
    return value == null ? JSONObject.NULL : value;
  }

  private Object storageSet(JSONObject params) throws Exception {
    if (storage == null) throw new BridgeException("storage", storageError);
    String key = requireKey(params);
    Object raw = params.has("value") ? params.opt("value") : null;
    String value;
    if (raw == null || raw == JSONObject.NULL) {
      value = null;
    } else if (raw instanceof CharSequence) {
      value = raw.toString();
    } else {
      value = Json.stringify(raw);
    }
    storage.set(key, value);
    JSONObject result = new JSONObject();
    result.put("ok", true);
    return result;
  }

  private static JSONObject coerceParams(Object raw, String method) throws BridgeException {
    if (raw == null || raw == JSONObject.NULL) return new JSONObject();
    if (raw instanceof JSONObject) return (JSONObject) raw;
    if ((raw instanceof CharSequence || raw instanceof Number)
      && ("events.close".equals(method) || "storage.get".equals(method))) {
      try {
        JSONObject params = new JSONObject();
        params.put("events.close".equals(method) ? "stream" : "key", String.valueOf(raw));
        return params;
      } catch (JSONException ignored) {
        throw new BridgeException("bad_request", "请求参数格式错误");
      }
    }
    throw new BridgeException("bad_request", "请求参数格式错误");
  }

  private static Object normalizeId(Object raw) {
    return raw == null ? JSONObject.NULL : raw;
  }

  private static String streamId(Object raw) throws BridgeException {
    if (raw instanceof JSONObject) raw = ((JSONObject) raw).opt("stream");
    if (raw == null || raw == JSONObject.NULL) {
      throw new BridgeException("bad_request", "缺少 stream 参数");
    }
    String value = String.valueOf(raw).trim();
    if (value.isEmpty()) throw new BridgeException("bad_request", "缺少 stream 参数");
    return value;
  }

  private static String requireString(JSONObject params, String name) throws BridgeException {
    String value = params.optString(name, "").trim();
    if (value.isEmpty()) throw new BridgeException("bad_request", "缺少 " + name + " 参数");
    return value;
  }

  static String requireFingerprint(JSONObject params) throws BridgeException {
    String fingerprint = Fingerprints.normalize(params.optString("fp", ""));
    if (fingerprint == null) throw new BridgeException("bad_request", "证书指纹格式不正确");
    return fingerprint;
  }

  static String requireToken(JSONObject params) throws BridgeException {
    String token = params.optString("token", "").trim();
    if (token.isEmpty()) throw new BridgeException("bad_request", "缺少连接令牌");
    for (int i = 0; i < token.length(); i++) {
      char ch = token.charAt(i);
      if (ch < 0x20 || ch == 0x7f) {
        throw new BridgeException("bad_request", "令牌格式不正确");
      }
    }
    return token;
  }

  private static String requireKey(JSONObject params) throws BridgeException {
    String key = params.optString("key", "").trim();
    if (key.isEmpty() || key.length() > 256) {
      throw new BridgeException("bad_request", "存储键格式不正确");
    }
    for (int i = 0; i < key.length(); i++) {
      char ch = key.charAt(i);
      if (ch < 0x20 || ch == 0x7f) {
        throw new BridgeException("bad_request", "存储键格式不正确");
      }
    }
    return key;
  }

  private String ack(Object id, boolean queued, String error) {
    return "{\"id\":" + Json.stringify(id) + ",\"queued\":" + queued
      + (error == null ? "" : ",\"error\":" + Json.quote(error)) + "}";
  }

  private void replySuccess(Object id, Object result) {
    deliver("{\"id\":" + Json.stringify(id) + ",\"ok\":true,\"result\":"
      + Json.stringify(result) + "}");
  }

  private void replyFailure(Object id, String code, String message) {
    String safeCode = code == null || code.isEmpty() ? "internal" : code;
    String safeMessage = message == null || message.isEmpty() ? "请求失败" : message;
    deliver("{\"id\":" + Json.stringify(id) + ",\"ok\":false,\"error\":"
      + Json.quote(safeMessage) + ",\"code\":" + Json.quote(safeCode) + "}");
  }

  private void replyGenericFailure(Object id, Exception error) {
    if (PinnedHttps.isFingerprintFailure(error)) {
      replyFailure(id, "fingerprint", PinnedHttps.FINGERPRINT_HINT);
    } else if (error instanceof SocketTimeoutException) {
      replyFailure(id, "network", "连接或读取超时，请检查电脑是否在线以及地址/端口是否正确");
    } else if (error instanceof UnknownHostException || error instanceof ConnectException) {
      replyFailure(id, "network", "无法连接电脑，请检查地址、端口与网络");
    } else if (error instanceof GeneralSecurityException) {
      replyFailure(id, "network", "TLS 连接失败，请重新核对连接信息");
    } else if (error instanceof JSONException) {
      replyFailure(id, "protocol", "数据格式不正确");
    } else if (error instanceof IOException) {
      replyFailure(id, "network", "网络请求失败，请检查电脑端手机网关是否开启");
    } else {
      replyFailure(id, "internal", "原生桥请求失败");
    }
  }

  private void deliver(String json) {
    try {
      callback.send(json);
    } catch (RuntimeException ignored) {
      // WebView 销毁后回调无处投递，请求线程不应因此崩溃。
    }
  }
}
