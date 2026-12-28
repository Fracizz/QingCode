package com.qingcode.next;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.URL;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.HttpsURLConnection;

public final class DesktopConnectionService extends Service {
  private static final String CHANNEL = "desktop_connection";
  private static final Object LOCK = new Object();
  // 本服务只检测断线，用这个编号告诉网关不必下发业务事件。
  private static final String KEEPALIVE_CLIENT = "keepalive";

  /** 仅在进程内存中保存原生桥当前使用的配对端点。 */
  static final class Endpoint {
    final Object owner;
    final URL url;
    final String fingerprint;
    final String token;

    Endpoint(Object owner, URL url, String fingerprint, String token) {
      this.owner = owner;
      this.url = url;
      this.fingerprint = fingerprint;
      this.token = token;
    }
  }

  private static DesktopConnectionService active;
  private static Endpoint endpoint;
  private static int runningCount;
  private static int pendingCount;
  private static JSONObject destination;

  static void updateActivity(int running, int pending, JSONObject address) {
    synchronized (LOCK) {
      runningCount = running;
      pendingCount = pending;
      destination = address;
      if (background && active != null) active.showNotification();
    }
  }
  private static boolean background;
  private static boolean bridgeStream;
  private final ScheduledExecutorService worker = Executors.newScheduledThreadPool(2);
  private ConnectivityManager connectivity;
  private ConnectivityManager.NetworkCallback networkCallback;
  private boolean routeAvailable = true;
  private HttpsURLConnection socket;
  private ScheduledFuture<?> task;
  private int generation;
  private int attempts;
  private boolean needsPairing;

  static Endpoint bridgeOpening(Object owner, URL url, String fingerprint, String token) {
    synchronized (LOCK) {
      endpoint = new Endpoint(owner, url, fingerprint, token);
      bridgeStream = true;
      if (active != null) active.reset();
      return endpoint;
    }
  }

  /** 页面切回仍开着的流，保活改为跟随这条流所连的电脑。 */
  static void bridgeResumed(Endpoint source) {
    synchronized (LOCK) {
      endpoint = source;
      bridgeStream = true;
      if (active != null) active.reset();
    }
  }

  static void bridgeClosed(Endpoint source) {
    synchronized (LOCK) {
      if (source != endpoint) return;
      bridgeStream = false;
      if (active != null) active.schedule(1);
    }
  }

  static void bridgeInterrupted(Object owner) {
    synchronized (LOCK) {
      if (endpoint == null || endpoint.owner != owner) return;
      bridgeStream = false;
      if (active != null) active.restart();
    }
  }

  static void clearEndpoint(Object owner) {
    synchronized (LOCK) {
      if (endpoint == null || endpoint.owner != owner) return;
      endpoint = null;
      bridgeStream = false;
      if (active != null) active.reset();
    }
  }

  static void setBackground(boolean value) {
    synchronized (LOCK) {
      background = value;
      if (!value && active != null) {
        active.reset();
        active.stopForeground(STOP_FOREGROUND_REMOVE);
        active.stopSelf();
        active = null;
      }
    }
  }

  @Override public void onCreate() {
    super.onCreate();
    ensureChannel(this);
    connectivity = getSystemService(ConnectivityManager.class);
    if (connectivity != null) {
      networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { updateRoute(true); }
        @Override public void onLost(Network network) { updateRoute(false); }
      };
      connectivity.registerDefaultNetworkCallback(networkCallback);
    }
  }

  private void updateRoute(boolean available) {
    PinnedHttps.forgetConnections();
    synchronized (LOCK) {
      routeAvailable = available;
      restart();
    }
  }

  private void restart() {
    synchronized (LOCK) {
      if (active != this || !background || bridgeStream) return;
      reset();
      schedule(0);
    }
  }

  // WebView 仍有原生事件流时复用它。页面无法重拨时，服务用同一指纹固定连接独立恢复。
  private void schedule(int delaySeconds) {
    if (active != this || !background || !routeAvailable || bridgeStream || endpoint == null || task != null || needsPairing) return;
    int expected = generation;
    Endpoint source = endpoint;
    task = worker.schedule(() -> maintain(source, expected), delaySeconds, TimeUnit.SECONDS);
  }

  private void reset() {
    generation++;
    attempts = 0;
    needsPairing = false;
    if (task != null) task.cancel(true);
    task = null;
    HttpsURLConnection old = socket;
    socket = null;
    if (old != null) worker.execute(() -> disconnect(old));
  }

  private void maintain(Endpoint source, int expected) {
    HttpsURLConnection connection = null;
    boolean repair = false;
    try {
      connection = PinnedHttps.openEvents(source.url, source.fingerprint, source.token, KEEPALIVE_CLIENT);
      synchronized (LOCK) {
        if (generation != expected) return;
        socket = connection;
        attempts = 0;
      }
      // 页面醒来会按游标补齐。服务只维持流和检测断线，避免累计无法投递的帧。
      try (InputStream input = connection.getInputStream()) {
        byte[] data = new byte[8192];
        while (!Thread.currentThread().isInterrupted() && input.read(data) != -1) { }
      }
    } catch (Exception error) {
      repair = PinnedHttps.isFingerprintFailure(error) ||
        (error instanceof BridgeException && "unauthorized".equals(((BridgeException) error).code));
    } finally {
      if (connection != null) disconnect(connection);
      synchronized (LOCK) {
        if (generation == expected) {
          socket = null;
          task = null;
          needsPairing = repair;
          schedule(Math.min(30, 1 << Math.min(attempts++, 5)));
        }
      }
    }
  }

  private static void disconnect(HttpsURLConnection connection) {
    try {
      connection.disconnect();
    } catch (RuntimeException ignored) {
      // 关闭旧流失败时由读超时结束，调度状态仍须清理。
    }
  }

  /** 切换语言后更新系统设置里可见的渠道名；渠道尚未创建时不提前创建。 */
  static void renameChannel(Context context) {
    NotificationManager notifications = context.getSystemService(NotificationManager.class);
    if (notifications.getNotificationChannel(CHANNEL) != null) ensureChannel(context);
    synchronized (LOCK) {
      if (background && active != null) active.showNotification();
    }
  }

  static String ensureChannel(Context context) {
    NotificationManager notifications = context.getSystemService(NotificationManager.class);
    // 同一 id 重复创建只会更新名称，用户调整过的通知设置保持不变。
    NotificationChannel channel = new NotificationChannel(CHANNEL,
      NativeLocale.string(context, R.string.desktop_connection_channel), NotificationManager.IMPORTANCE_LOW);
    // 常驻摘要里的待处理对话已有各自的通知，不能再占一个角标。
    channel.setShowBadge(false);
    notifications.createNotificationChannel(channel);
    return CHANNEL;
  }

  // 调用方持有 LOCK，确保标题和点按去向属于同一次更新。
  private void showNotification() {
    int title = pendingCount > 0
      ? (runningCount > 0 ? R.string.chat_activity : R.string.chat_pending)
      : (runningCount > 0 ? R.string.chat_running : R.string.desktop_connection_return);
    PendingIntent openApp = ChatNotificationActivity.open(this, destination);
    Notification.Builder builder = new Notification.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_connection_notification)
      .setContentTitle(String.format(NativeLocale.string(this, title), runningCount, pendingCount))
      .setOnlyAlertOnce(true)
      .setContentIntent(openApp)
      .setOngoing(true)
      .setShowWhen(false);
    // 短暂切换应用、打开系统弹窗时，尽量避免空闲通知闪现。
    if (Build.VERSION.SDK_INT >= 31 && runningCount == 0 && pendingCount == 0) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_DEFERRED);
    }
    startForeground(1, builder.build());
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    synchronized (LOCK) {
      // 快速切回时 onResume 可能先到。先履行前台服务的启动约定，再结束这次启动。
      showNotification();
      if (!background) {
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf(startId);
        return START_NOT_STICKY;
      }
      active = this;
      routeAvailable = connectivity == null || connectivity.getActiveNetwork() != null;
      schedule(1);
    }
    return START_NOT_STICKY;
  }

  @Override public IBinder onBind(Intent intent) {
    return null;
  }

  @Override public void onDestroy() {
    if (networkCallback != null) connectivity.unregisterNetworkCallback(networkCallback);
    synchronized (LOCK) {
      if (active == this) active = null;
      reset();
      worker.shutdown();
    }
    super.onDestroy();
  }
}
