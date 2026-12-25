package com.qingcode.next;

import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.util.AtomicFile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** URI 只在处理系统授权时使用；队列只保存检查后的文字和图片。 */
final class ShareInbox {
  private static final int MAX_PENDING = 8;
  private static final int MAX_TEXT = 64 * 1024;
  private static final long TTL = 10 * 60_000L;
  private static final ThreadPoolExecutor WORK = new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
    new ArrayBlockingQueue<>(MAX_PENDING));
  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  private static final Object FILE_LOCK = new Object();
  private final Context context;
  private final File directory;
  private final NativeInputs images;

  ShareInbox(Context context) {
    this.context = context.getApplicationContext();
    directory = new File(context.getNoBackupFilesDir(), "system-share");
    images = new NativeInputs(this.context, null);
  }

  static boolean accepts(Intent intent) {
    return intent != null && (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
  }

  void capture(Intent intent, Runnable changed, Runnable full) {
    long at = System.currentTimeMillis();
    long sequence = android.os.SystemClock.elapsedRealtimeNanos();
    try {
      WORK.execute(() -> {
        try {
          JSONObject item = readIntent(intent, at).put("sequence", sequence);
          if (store(item)) MAIN.post(changed);
          else MAIN.post(full);
        } catch (IOException | JSONException | RuntimeException ignored) {
          MAIN.post(full);
        }
      });
    } catch (RejectedExecutionException ignored) {
      MAIN.post(full);
    }
  }

  private JSONObject readIntent(Intent intent, long at) throws JSONException {
    String text = "";
    JSONArray issues = new JSONArray();
    LinkedHashSet<Uri> uris = new LinkedHashSet<>();
    try {
      ClipData clip = intent.getClipData();
      CharSequence shared = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
      if (shared == null && clip != null && clip.getItemCount() > 0) shared = clip.getItemAt(0).getText();
      if (shared != null) {
        if (shared.length() > MAX_TEXT) issues.put("text_size");
        else text = shared.toString().replaceAll("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]", "");
      }
      if (clip != null) {
        if (clip.getItemCount() > NativeFileRules.MAX_IMAGE_COUNT) issues.put("count");
        for (int i = 0; i < Math.min(clip.getItemCount(), NativeFileRules.MAX_IMAGE_COUNT); i++) {
          Uri uri = clip.getItemAt(i).getUri();
          if (uri != null) uris.add(uri);
        }
      }
      if (uris.isEmpty()) {
        Object streams = intent.getExtras() == null ? null : intent.getExtras().get(Intent.EXTRA_STREAM);
        if (streams instanceof Uri) uris.add((Uri) streams);
        else if (streams instanceof java.util.List) {
          var values = (java.util.List<?>) streams;
          if (values.size() > NativeFileRules.MAX_IMAGE_COUNT) issues.put("count");
          for (int i = 0; i < Math.min(values.size(), NativeFileRules.MAX_IMAGE_COUNT); i++) {
            if (values.get(i) instanceof Uri) uris.add((Uri) values.get(i));
            else issues.put("address");
          }
        } else if (streams != null) issues.put("address");
      }
    } catch (RuntimeException ignored) {
      issues.put("address");
    }

    JSONArray accepted = new JSONArray();
    int remaining = NativeFileRules.MAX_IMAGE_BYTES;
    int left = uris.size();
    int index = 0;
    for (Uri uri : uris) {
      if (System.currentTimeMillis() - at >= TTL) break;
      int budget = remaining / left--;
      try {
        validate(uri);
        if (budget <= 0) throw new BridgeException("size", "图片超过大小限制");
        JSONObject image = images.readSharedImage(uri, index++, budget, "medium");
        remaining -= image.getInt("bytes");
        image.remove("bytes");
        accepted.put(image);
      } catch (BridgeException error) {
        issues.put(error.code);
      } catch (SecurityException ignored) {
        issues.put("permission");
      } catch (IOException | RuntimeException ignored) {
        issues.put("format");
      }
    }
    if (text.trim().isEmpty() && accepted.length() == 0 && issues.length() == 0) issues.put("empty");
    return new JSONObject().put("id", UUID.randomUUID().toString()).put("at", at)
      .put("expiresAt", at + TTL).put("text", text).put("images", accepted).put("issues", issues);
  }

  private void validate(Uri uri) throws BridgeException {
    String authority = uri.getAuthority();
    if (!NativeFileRules.sharedImageAddress(uri.getScheme(), authority, uri.getPath(), context.getPackageName())) {
      throw new BridgeException("address", "分享地址不受支持");
    }
    var provider = context.getPackageManager().resolveContentProvider(authority, 0);
    if (provider != null && provider.applicationInfo.uid == Process.myUid()) {
      throw new BridgeException("address", "分享地址不受支持");
    }
    if (context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
        != PackageManager.PERMISSION_GRANTED) {
      throw new BridgeException("permission", "无法读取分享图片");
    }
  }

  JSONArray summaries() throws JSONException {
    synchronized (FILE_LOCK) {
      var items = new java.util.ArrayList<JSONObject>();
      for (File file : files()) {
        JSONObject item = read(new AtomicFile(file));
        if (item != null) items.add(item);
      }
      items.sort(Comparator.comparingLong((JSONObject item) -> item.optLong("at")).thenComparingLong(item -> item.optLong("sequence")));
      JSONArray summaries = new JSONArray();
      for (JSONObject item : items) {
        summaries.put(new JSONObject()
          .put("id", item.getString("id")).put("expiresAt", item.getLong("expiresAt"))
          .put("hasText", !item.getString("text").trim().isEmpty()).put("imageCount", item.getJSONArray("images").length())
          .put("issues", item.getJSONArray("issues")));
      }
      return summaries;
    }
  }

  JSONObject pending(String id) {
    synchronized (FILE_LOCK) {
      return read(file(id));
    }
  }

  boolean remove(String id) {
    synchronized (FILE_LOCK) {
      AtomicFile file = file(id);
      file.delete();
      return !file.getBaseFile().exists();
    }
  }

  private boolean store(JSONObject item) throws JSONException, IOException {
    synchronized (FILE_LOCK) {
      int pending = 0;
      for (File existing : files()) {
        if (read(new AtomicFile(existing)) != null) pending++;
      }
      long expires = item.getLong("expiresAt");
      if (expires <= System.currentTimeMillis()) return true;
      if (pending >= MAX_PENDING) return false;
      String id = item.getString("id");
      AtomicFile file = file(id);
      FileOutputStream output = file.startWrite();
      try {
        output.write(item.toString().getBytes(StandardCharsets.UTF_8));
        file.finishWrite(output);
      } catch (IOException error) {
        file.failWrite(output);
        throw error;
      }
      MAIN.postDelayed(() -> remove(id), Math.max(0, expires - System.currentTimeMillis()));
      return true;
    }
  }

  private JSONObject read(AtomicFile file) {
    try {
      JSONObject item = new JSONObject(new String(file.readFully(), StandardCharsets.UTF_8));
      long now = System.currentTimeMillis();
      if (item.getLong("at") <= now && item.getLong("expiresAt") > now) return item;
    } catch (IOException | JSONException ignored) {
      // 过期、损坏和中断写入的记录都不交给页面。
    }
    file.delete();
    return null;
  }

  private AtomicFile file(String id) {
    if (id == null || !id.matches("[a-f0-9-]{36}")) throw new IllegalArgumentException("分享编号无效");
    return new AtomicFile(new File(directory, id));
  }

  private File[] files() {
    String[] names = directory.list((dir, name) -> name.matches("[a-f0-9-]{36}(\\.(new|bak))?"));
    return names == null ? new File[0] : Arrays.stream(names).map(name -> name.substring(0, 36)).distinct()
      .map(name -> new File(directory, name)).toArray(File[]::new);
  }
}
