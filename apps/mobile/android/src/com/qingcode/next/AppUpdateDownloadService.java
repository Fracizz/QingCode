package com.qingcode.next;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import org.json.JSONObject;

/** 在线 APK 下载随进程内的前台服务继续运行，页面重新打开时从原生层读取进度和结果。 */
public final class AppUpdateDownloadService extends Service {
  private static final int PROGRESS_ID = 4;
  private static final int RESULT_ID = 5;
  private static Download current;

  private final DownloadWakeLock wakeLock = new DownloadWakeLock();
  private final Handler main = new Handler(Looper.getMainLooper());
  private Thread worker;

  private static final class Download {
    final JSONObject params;
    JSONObject result;
    String error;
    boolean finished;
    boolean cancelled;
    Thread thread;

    Download(JSONObject params) {
      this.params = params;
    }

    String version() {
      return params.optString("version");
    }
  }

  static synchronized Object enqueue(Context context, JSONObject params) throws Exception {
    AppUpdates.beginOperation();
    Download previous = current;
    current = new Download(params);
    try {
      context.startForegroundService(new Intent(context, AppUpdateDownloadService.class));
    } catch (RuntimeException error) {
      current = previous;
      AppUpdates.finishOperation();
      throw new BridgeException("update_background", "无法启动后台下载，请回到应用前台重试");
    }
    AppUpdates.resetProgress();
    return status();
  }

  static synchronized Object status() throws Exception {
    Download download = current;
    if (download == null) return JSONObject.NULL;
    JSONObject progress = AppUpdates.progress().put("version", download.version());
    String source = download.params.optString("source");
    if (!source.isEmpty()) progress.put("source", source);
    if (!download.finished) return progress.put("state", "running");
    if (download.error != null) return progress.put("state", "failed").put("error", download.error);
    String id = download.result.optString("id");
    if (id.isEmpty()) return progress.put("state", "current");
    if (!AppUpdates.hasStagedArchive(id)) return JSONObject.NULL;
    return progress.put("state", "ready").put("id", id);
  }

  /** 取消正在进行的下载，网页随后轮询到空状态即可改从其他来源下载。 */
  static synchronized Object cancel() throws Exception {
    Download download = current;
    if (download != null && !download.finished) {
      download.cancelled = true;
      if (download.thread != null) download.thread.interrupt();
      AppUpdates.abortDownload();
    }
    return status();
  }

  private static synchronized boolean attach(Download download) {
    download.thread = Thread.currentThread();
    return !download.cancelled;
  }

  private static synchronized Download activeDownload() {
    return current != null && !current.finished ? current : null;
  }

  private static synchronized void complete(Download download, JSONObject result, String error) {
    download.result = result;
    download.error = error;
    download.finished = true;
    if (download.cancelled) {
      download.result = null;
      download.error = null;
      if (current == download) current = null;
    }
    AppUpdates.finishOperation();
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    Download download = activeDownload();
    String title = NativeLocale.string(this, R.string.app_name);
    if (download != null) title = format(R.string.download_running, download.version());
    Notification notification = notification(title).setOngoing(true).setProgress(0, 0, true).build();
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(PROGRESS_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
      } else {
        startForeground(PROGRESS_ID, notification);
      }
    } catch (RuntimeException error) {
      if (download != null) complete(download, null, "无法启动后台下载，请回到应用前台重试");
      stopSelf(startId);
      return START_NOT_STICKY;
    }

    if (download == null) {
      stopForeground(STOP_FOREGROUND_REMOVE);
      stopSelf(startId);
    } else {
      wakeLock.keepAwake(this);
      worker = new Thread(() -> runDownload(download, startId), "qn-apk-download");
      worker.start();
    }
    return START_NOT_STICKY;
  }

  private void runDownload(Download download, int startId) {
    JSONObject result = null;
    String error = null;
    try {
      if (!attach(download)) throw new BridgeException("update_timeout", "读取更新超时或已取消");
      result = AppUpdates.releaseDownload(getApplicationContext(), download.params);
    } catch (BridgeException exception) {
      error = exception.getMessage();
    } catch (Exception exception) {
      error = "下载或校验更新失败，请重试。";
    }
    complete(download, result, error);
    final boolean failed = download.error != null;
    final boolean available = download.result != null && download.result.optBoolean("available");
    main.post(() -> {
      try {
        if (!failed && !available) return;
        int title = failed ? R.string.download_failed : R.string.update_download_done;
        getSystemService(NotificationManager.class).notify(RESULT_ID,
          notification(format(title, download.version())).setAutoCancel(true).build());
      } catch (SecurityException ignored) {
        // 系统限制通知时仍可在应用内查询校验结果。
      } finally {
        // 结果发出后才退出前台，避免进程在最后一步被挂起。
        if (stopSelfResult(startId)) stopForeground(STOP_FOREGROUND_REMOVE);
      }
    });
  }

  private Notification.Builder notification(String title) {
    ProjectDownloadService.createChannel(this, getSystemService(NotificationManager.class));
    PendingIntent open = PendingIntent.getActivity(this, 4, new Intent(this, MainActivity.class),
      PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(this, ProjectDownloadService.CHANNEL)
      .setSmallIcon(R.drawable.ic_download_notification)
      .setContentTitle(title)
      .setContentIntent(open);
  }

  private String format(int id, String version) {
    return String.format(NativeLocale.string(this, id), version);
  }

  @Override public void onDestroy() {
    if (worker != null) worker.interrupt();
    wakeLock.release();
    super.onDestroy();
  }

  @Override public void onTimeout(int startId, int fgsType) {
    stopSelf(startId);
  }

  @Override public IBinder onBind(Intent intent) {
    return null;
  }
}
