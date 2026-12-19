package com.qingcode.next;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;

final class ApkTransfer {
  private ApkTransfer() {}

  static long length(long expected, long responseLength) throws BridgeException {
    if (expected > 0 && responseLength >= 0 && expected != responseLength) throw sizeError();
    long length = expected > 0 ? expected : responseLength;
    if (length == 0) throw sizeError();
    if (length > NativeFileRules.MAX_DOWNLOAD_BYTES) throw new BridgeException("file_size", "APK 大小超过 512 MiB");
    return length;
  }

  static void copy(InputStream input, OutputStream output, long length, boolean fixedLength,
      BooleanSupplier timedOut, LongConsumer progress) throws IOException, BridgeException {
    if (input == null) throw new IOException("missing APK stream");
    byte[] buffer = new byte[64 * 1024];
    long total = 0;
    // HTTP 已声明响应长度时，收齐即结束。只有发布页大小、分块传输或本地文件时仍读到 EOF，拒绝多余数据。
    while (!fixedLength || total < length) {
      int read = input.read(buffer);
      if (read == -1) break;
      if (Thread.currentThread().isInterrupted() || timedOut.getAsBoolean()) {
        throw new BridgeException("update_timeout", "读取更新超时或已取消");
      }
      total += read;
      if (total > NativeFileRules.MAX_DOWNLOAD_BYTES) throw new BridgeException("file_size", "APK 大小超过 512 MiB");
      if (length >= 0 && total > length) throw sizeError();
      output.write(buffer, 0, read);
      if (progress != null) progress.accept(total);
    }
    if (total == 0 || (length >= 0 && total != length)) throw sizeError();
  }

  private static BridgeException sizeError() {
    return new BridgeException("update_size", "安装包为空或下载不完整");
  }
}
