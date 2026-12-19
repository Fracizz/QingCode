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
    final String id = UUID.randomUUID().toString();
    final Request request;
    volatile long written;
    long lastNotify;
    volatile String state = "running";
    volatile String error;
    volatile int failureHint;
    volatile String savedName;
    volatile boolean cancelled;

    Task(Request request) {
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
  private Listener listener;

  private BackgroundDownloads(Context context) {
    this.context = context;
  }

  static synchronized BackgroundDownloads get(Context context) {
    if (instance == null) instance = new BackgroundDownloads(context.getApplicationContext());
    return instance;
  }

  /** 选择保存位置期间先占位，避免并发开始两个下载。 */
  synchronized void reserve() throws BridgeException {
    if (reserved || (current != null && current.running())) {
      throw new BridgeException("download_busy", "请先完成或取消当前下载");
    }
    reserved = true;
  }

  synchronized void release() {
    reserved = false;
  }

  JSONObject start(Request request) throws Exception {
    Task task = new Task(request);
    Task previous;
    synchronized (this) {
      previous = current;
      current = task;
    }
    try {
      context.startForegroundService(new Intent(context, ProjectDownloadService.class));
    } catch (RuntimeException error) {
      synchronized (this) {
        current = previous;
      }
      throw new BridgeException("download_background", "无法启动后台下载，请回到应用前台重试");
    }
    release();
    Thread thread = new Thread(() -> run(task), "qn-download");
    thread.setDaemon(true);
    thread.start();
    return snapshot(task);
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
    boolean saved = false;
    try {
      ContentResolver resolver = context.getContentResolver();
      try (OutputStream output = resolver.openOutputStream(request.destination, "wt")) {
        if (output == null) throw new IOException("output stream unavailable");
        download(task, output);
      }
      if (task.cancelled) throw new Cancelled();
      task.savedName = finalizeDestination(request);
      saved = true;
      task.state = "done";
    } catch (Cancelled error) {
      task.state = "cancelled";
    } catch (Exception error) {
      if (task.cancelled) {
        task.state = "cancelled";
      } else {
        task.error = describe(error);
        task.failureHint = failureHint(error);
        task.state = "failed";
      }
    } finally {
      // 只清理未完成的目标文件；凭据随请求对象释放，不写日志。
      if (!saved) removeDestination(context, request.destination, request.mediaStore);
      request.token = "";
      notifyChanged(task);
    }
  }

  private void download(Task task, OutputStream output) throws Exception {
    ProjectFileTransfer.copy(task.request.size, (offset, version) -> read(task, offset, version), output, written -> {
      task.written = written;
      long now = SystemClock.elapsedRealtime();
      if (written < task.request.size && now - task.lastNotify >= 500) {
        task.lastNotify = now;
        notifyChanged(task);
      }
    });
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
