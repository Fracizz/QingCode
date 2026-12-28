package com.qingcode.next;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.MediaStore;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URL;
import java.util.UUID;

/**
 * 进程级下载管理。下载线程直接经电脑网关读取分块并写入目标文件，不依赖 WebView，
 * 配合前台服务在应用切到后台或页面销毁后继续运行。
 */
final class BackgroundDownloads {
  static final class Request {
    URL rpc;
    String fingerprint;
    String token;
    String projectId;
    String targetId;
    String path;
    String name;
    String mime;
    long size;
    Uri destination;
    boolean mediaStore;
  }

  interface Listener {
    void changed(Task task);
  }

  static final class Task {
    final String id;
    ProjectDownloadCheckpoint checkpoint;
    boolean started;
    final Request request;
    volatile long written;
    long lastNotify;
    volatile String state = "running";
    volatile String error;
    volatile int failureHint;
    volatile String savedName;
    volatile boolean cancelled;

    Task(String id, Request request) {
      this.id = id;
      this.request = request;
    }

    boolean running() {
      return "running".equals(state);
    }
  }

  private static final int MAX_ATTEMPTS = 4;
  private static BackgroundDownloads instance;

  private final Context context;
  private Task current;
  private boolean reserved;
  private boolean restoring;
  private String cancelOnRestore;
  private Listener listener;

  private BackgroundDownloads(Context context) {
    this.context = context;
  }

  static synchronized BackgroundDownloads get(Context context) {
    if (instance == null) instance = new BackgroundDownloads(context.getApplicationContext());
    return instance;
  }

  /** 部分系统划掉任务后不马上重投服务，重开应用时再尝试一次。 */
  synchronized void resumeIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || current != null || reserved || restoring
        || !SecureStorage.hasDownload(context)) return;
    try {
      context.startForegroundService(new Intent(context, ProjectDownloadService.class));
    } catch (IllegalStateException | SecurityException ignored) {
      // 此时若应用已不在前台，下次恢复时再试。
    }
  }

  /** 选择保存位置期间先占位，避免并发开始两个下载。 */
  synchronized void reserve() throws BridgeException {
    if (reserved || restoring || (current != null && current.running())) {
      throw new BridgeException("download_busy", "请先完成或取消当前下载");
    }
    reserved = true;
  }

  synchronized void release() {
    reserved = false;
  }

  JSONObject start(Request request, JSONObject params) throws Exception {
    Task task = new Task(UUID.randomUUID().toString(), request);
    if (request.mediaStore) task.checkpoint = ProjectDownloadCheckpoint.create(context, task.id, params);
    Task previous;
    synchronized (this) {
      previous = current;
      current = task;
    }
    try {
      context.startForegroundService(new Intent(context, ProjectDownloadService.class));
    } catch (RuntimeException error) {
      if (task.checkpoint != null) ProjectDownloadCheckpoint.clear(context);
      synchronized (this) {
        current = previous;
      }
      throw new BridgeException("download_background", "无法启动后台下载，请回到应用前台重试");
    }
    release();
    return snapshot(task);
  }

  /** 由服务进入前台并取得唤醒锁后调用。系统重投和用户重开应用可能同时到达。 */
  synchronized void begin(String cancelId, Runnable unavailable) {
    if (cancelId != null) {
      if (current == null) cancelOnRestore = cancelId;
      else if (current.id.equals(cancelId)) current.cancelled = true;
    }
    if (restoring || (current != null && (!current.running() || current.started))) return;
    if (current == null && reserved) {
      unavailable.run();
      return;
    }
    if (current == null) restoring = true;
    else current.started = true;
    new Thread(() -> {
      Task task = current();
      if (task == null) {
        try {
          task = ProjectDownloadCheckpoint.restore(context);
        } catch (Exception ignored) {
          // 密钥失效或旧记录不可读时不再反复唤起服务。
          ProjectDownloadCheckpoint.clear(context);
        }
        synchronized (this) {
          restoring = false;
          if (task != null) {
            current = task;
            task.started = true;
            task.cancelled = task.id.equals(cancelOnRestore);
          }
          cancelOnRestore = null;
        }
        if (task == null) {
          unavailable.run();
          return;
        }
        notifyChanged(task);
      }
      run(task);
    }, "qn-download").start();
  }

  synchronized Object status(String id) {
    Task task = current;
    if (task == null || (!id.isEmpty() && !task.id.equals(id))) return JSONObject.NULL;
    try {
      return snapshot(task);
    } catch (JSONException error) {
      return JSONObject.NULL;
    }
  }

  void cancel(String id) {
    Task task;
    synchronized (this) {
      task = current;
    }
    if (task != null && task.running() && (id.isEmpty() || task.id.equals(id))) task.cancelled = true;
  }

  synchronized Task current() {
    return current;
  }

  synchronized void setListener(Listener listener) {
    this.listener = listener;
  }

  private void notifyChanged(Task task) {
    Listener target;
    synchronized (this) {
      target = listener;
    }
    if (target != null) {
      try {
        target.changed(task);
      } catch (RuntimeException ignored) {
        // 通知更新失败不影响下载。
      }
    }
  }

  private void run(Task task) {
    Request request = task.request;
    ProjectDownloadCheckpoint checkpoint = task.checkpoint;
    boolean remove = checkpoint == null;
    String state = "failed";
    try {
      ContentResolver resolver = context.getContentResolver();
      if (checkpoint != null && checkpoint.published(context, request.destination)) {
        task.savedName = ProjectDownloads.displayName(resolver, request.destination, request.name);
        task.written = request.size;
      } else {
        remove = true;
        if (task.cancelled) throw new Cancelled();
        if (checkpoint == null) {
          // Android 8/9 直接写入系统文件选择器授予的位置。
          try (OutputStream output = openDestination(request)) {
            ProjectFileTransfer.copy(request.size, (offset, version) -> read(task, offset, version), output,
              written -> progress(task, written));
          }
        } else {
          stageAndSave(task, checkpoint);
        }
        if (task.cancelled) throw new Cancelled();
        task.savedName = finalizeDestination(request);
      }
      remove = false;
      state = "done";
    } catch (Exception error) {
      if (task.cancelled || error instanceof Cancelled) {
        state = "cancelled";
      } else {
        task.error = describe(error);
        task.failureHint = failureHint(error);
      }
    } finally {
      if (remove && request.destination != null) removeDestination(context, request.destination, request.mediaStore);
      if (checkpoint != null) ProjectDownloadCheckpoint.clear(context);
      task.checkpoint = null;
      request.token = "";
      // 释放单任务槽之前必须清完旧记录，否则可能误删下一个下载。
      task.state = state;
      notifyChanged(task);
    }
  }

  private OutputStream openDestination(Request request) throws IOException {
    OutputStream output = context.getContentResolver().openOutputStream(request.destination, "wt");
    if (output == null) throw new IOException("output stream unavailable");
    return output;
  }

  /** 网络传输只写私有目录。收齐后再短暂创建公共目录里的 pending 条目。 */
  private void stageAndSave(Task task, ProjectDownloadCheckpoint checkpoint) throws Exception {
    Request request = task.request;
    ProjectFileTransfer.stage(checkpoint.file, request.size, checkpoint.version(), (offset, version) -> {
      ProjectFileTransfer.Chunk chunk = read(task, offset, version);
      if (offset == 0) checkpoint.rememberVersion(chunk.version);
      return chunk;
    }, written -> progress(task, written));
    if (task.cancelled) throw new Cancelled();
    if (request.destination == null) {
      request.destination = ProjectDownloads.insertDownload(context, request.name, request.mime);
      checkpoint.rememberDestination(request.destination);
    }
    try (FileInputStream input = new FileInputStream(checkpoint.file);
         OutputStream output = openDestination(request)) {
      byte[] buffer = new byte[NativeFileRules.DATA_CHUNK_BYTES];
      long copied = 0;
      for (int n; (n = input.read(buffer)) != -1; ) {
        if (task.cancelled) throw new Cancelled();
        output.write(buffer, 0, n);
        copied += n;
      }
      if (copied != request.size) throw new IOException("incomplete download");
    }
  }

  private void progress(Task task, long written) {
    task.written = written;
    long now = SystemClock.elapsedRealtime();
    if (written < task.request.size && now - task.lastNotify >= 500) {
      task.lastNotify = now;
      notifyChanged(task);
    }
  }

  /** 读取一个分块；网络抖动时重试，文件冲突等业务错误直接失败。 */
  private ProjectFileTransfer.Chunk read(Task task, long offset, String version) throws Exception {
    Request request = task.request;
    JSONObject params = new JSONObject()
      .put("projectId", request.projectId)
      .put("targetId", request.targetId)
      .put("path", request.path)
      .put("offset", offset)
      .put("length", NativeFileRules.DATA_CHUNK_BYTES);
    if (version != null) params.put("version", version);
    JSONObject body = new JSONObject().put("method", "mobile.files.read").put("params", params);
    for (int attempt = 1; ; attempt++) {
      if (task.cancelled) throw new Cancelled();
      try {
        Object result = PinnedHttps.exchangeJson(request.rpc, request.fingerprint, request.token, body);
        if (!(result instanceof JSONObject chunk)) throw new BridgeException("protocol", "电脑返回了无效的文件信息");
        return new ProjectFileTransfer.Chunk(chunk.optLong("size", -1), chunk.optString("version", ""),
          chunk.optLong("length", -1), chunk.optString("content", ""));
      } catch (IOException | BridgeException error) {
        if (error instanceof BridgeException bridge && !("timeout".equals(bridge.code) ||
          "network".equals(bridge.code) || "not_connected".equals(bridge.code))) throw error;
        if (attempt >= MAX_ATTEMPTS || PinnedHttps.isFingerprintFailure(error)) throw error;
        try {
          Thread.sleep(1500L * attempt);
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
          throw error;
        }
      }
    }
  }

  private String finalizeDestination(Request request) throws IOException {
    ContentResolver resolver = context.getContentResolver();
    if (request.mediaStore && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ContentValues values = new ContentValues();
      values.put(MediaStore.MediaColumns.IS_PENDING, 0);
      if (resolver.update(request.destination, values, null, null) <= 0) throw new IOException("download not published");
      String actual = ProjectDownloads.displayName(resolver, request.destination, request.name);
      // 个别系统仍会追加 .bin，这里改回原文件名。
      if (!actual.equals(request.name) && actual.toLowerCase(java.util.Locale.ROOT).endsWith(".bin")
        && !request.name.toLowerCase(java.util.Locale.ROOT).endsWith(".bin")) {
        ContentValues rename = new ContentValues();
        rename.put(MediaStore.MediaColumns.DISPLAY_NAME, request.name);
        try {
          resolver.update(request.destination, rename, null, null);
          actual = ProjectDownloads.displayName(resolver, request.destination, request.name);
        } catch (RuntimeException ignored) {
          // 改名失败时保留系统给出的名称。
        }
      }
      return actual;
    }
    return ProjectDownloads.displayName(resolver, request.destination, request.name);
  }

  static void removeDestination(Context context, Uri destination, boolean mediaStore) {
    if (mediaStore) {
      try {
        context.getContentResolver().delete(destination, null, null);
      } catch (RuntimeException ignored) {
        // 删除失败时 pending 文件会被系统定期清理。
      }
    } else {
      ProjectDownloads.deleteDocument(context, destination);
    }
  }

  private static String describe(Exception error) {
    if (error instanceof BridgeException) return error.getMessage();
    if (PinnedHttps.isFingerprintFailure(error)) return PinnedHttps.FINGERPRINT_HINT;
    if (error instanceof IOException) return "网络中断或存储写入失败，请检查后重新下载";
    return "下载失败";
  }

  /** 通知栏按错误类别取原生资源，应用内仍可查看网关返回的具体原因。 */
  private static int failureHint(Exception error) {
    if (error instanceof BridgeException bridge) {
      return switch (bridge.code) {
        case "conflict" -> R.string.download_file_changed;
        case "unauthorized" -> R.string.download_pair_again;
        default -> R.string.download_retry;
      };
    }
    if (PinnedHttps.isFingerprintFailure(error)) return R.string.download_pair_again;
    if (error instanceof IOException) return R.string.download_check_connection_storage;
    return R.string.download_retry;
  }

  private static JSONObject snapshot(Task task) throws JSONException {
    JSONObject result = new JSONObject()
      .put("id", task.id)
      .put("name", task.request.name)
      .put("path", task.request.path)
      .put("size", task.request.size)
      .put("written", task.written)
      .put("state", task.state)
      .put("auto", task.request.mediaStore);
    if (task.error != null) result.put("error", task.error);
    if (task.savedName != null) result.put("savedName", task.savedName);
    return result;
  }

  private static final class Cancelled extends Exception {
    Cancelled() {
      super("cancelled", null, false, false);
    }
  }
}
