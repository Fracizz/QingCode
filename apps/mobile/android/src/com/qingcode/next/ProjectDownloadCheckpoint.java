package com.qingcode.next;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.MediaStore;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

/** 只允许一个活动下载。私有分块文件与加密的请求、版本和发布位置一起恢复。 */
final class ProjectDownloadCheckpoint {
  private static final String FILE_NAME = "project-download.part";
  private final SecureStorage storage;
  private final JSONObject record;
  final File file;

  private ProjectDownloadCheckpoint(Context context, SecureStorage storage, JSONObject record) {
    this.storage = storage;
    this.record = record;
    this.file = new File(context.getNoBackupFilesDir(), FILE_NAME);
  }

  static ProjectDownloadCheckpoint create(Context context, String id, JSONObject params) throws Exception {
    JSONObject request = new JSONObject(params, new String[] {
      "host", "port", "fp", "token", "projectId", "targetId", "path", "name", "size"
    });
    JSONObject record = new JSONObject().put("id", id).put("request", request);
    ProjectDownloadCheckpoint checkpoint = new ProjectDownloadCheckpoint(context, new SecureStorage(context), record);
    if (checkpoint.file.exists() && !checkpoint.file.delete()) throw new IOException("无法清理上次下载");
    checkpoint.storage.setDownload(record.toString());
    return checkpoint;
  }

  static BackgroundDownloads.Task restore(Context context) throws Exception {
    SecureStorage storage = new SecureStorage(context);
    String raw = storage.getDownload();
    if (raw == null) return null;
    JSONObject record = new JSONObject(raw);
    BackgroundDownloads.Request request = ProjectDownloads.parse(record.getJSONObject("request"));
    request.mediaStore = true;
    if (record.has("uri")) request.destination = Uri.parse(record.getString("uri"));
    BackgroundDownloads.Task task = new BackgroundDownloads.Task(record.getString("id"), request);
    task.checkpoint = new ProjectDownloadCheckpoint(context, storage, record);
    return task;
  }

  String version() {
    return record.optString("version", null);
  }

  void rememberVersion(String version) throws Exception {
    storage.setDownload(record.put("version", version).toString());
  }

  /** 在最后一次本地复制期间也可能被回收。已发布的条目不能再次截断或删除。 */
  boolean published(Context context, Uri uri) throws IOException {
    if (uri == null) return false;
    String column = MediaStore.MediaColumns.IS_PENDING;
    try (Cursor cursor = context.getContentResolver().query(uri, new String[] { column }, null, null, null)) {
      if (cursor == null || !cursor.moveToFirst()) throw new IOException("下载位置已失效");
      return cursor.getInt(0) == 0;
    }
  }

  void rememberDestination(Uri uri) throws Exception {
    storage.setDownload(record.put("uri", uri.toString()).toString());
  }

  static void clear(Context context) {
    SecureStorage.clearDownload(context);
    new File(context.getNoBackupFilesDir(), FILE_NAME).delete();
  }
}
