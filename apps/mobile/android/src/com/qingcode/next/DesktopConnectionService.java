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
      if (active != null) active.showNotification();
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
      if (active == null) return;
      if (value) active.schedule(1);
      else active.reset();
    }
  }

  @Override public void onCreate() {
    super.onCreate();
    showNotification();
    connectivity = getSystemService(ConnectivityManager.class);
    synchronized (LOCK) {
      active = this;
      routeAvailable = connectivity == null || connectivity.getActiveNetwork() != null;
      schedule(1);
    }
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
    if (notifications.getNotificationChannel(CHANNEL) != null) createChannel(context, notifications);
  }

  private static void createChannel(Context context, NotificationManager notifications) {
    // 同一 id 重复创建只会更新名称，用户调整过的通知设置保持不变。
    notifications.createNotificationChannel(new NotificationChannel(CHANNEL,
      NativeLocale.string(context, R.string.desktop_connection_channel), NotificationManager.IMPORTANCE_LOW));
  }

  private void showNotification() {
    createChannel(this, getSystemService(NotificationManager.class));
    PendingIntent openApp;
    String title;
    synchronized (LOCK) {
      openApp = ChatNotificationActivity.open(this, destination);
      title = runningCount + pendingCount > 0
        ? String.format(NativeLocale.string(this, R.string.chat_activity), runningCount, pendingCount)
        : NativeLocale.string(this, R.string.desktop_connection_title);
    }
    Notification notification = new Notification.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_connection_notification)
      .setContentTitle(title)
      .setOnlyAlertOnce(true)
      .setContentIntent(openApp)
      .setOngoing(true)
      .setShowWhen(false)
      .build();
    startForeground(1, notification);
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    // 运行中切换语言时 Activity 会再次启动本服务，借此刷新通知文字。
    showNotification();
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
