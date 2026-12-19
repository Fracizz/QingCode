package com.qingcode.next;

import java.io.OutputStream;
import java.util.function.LongConsumer;

/** 逐块核对版本和长度，最后一块通过校验后即可在本地完成保存。 */
final class ProjectFileTransfer {
  private ProjectFileTransfer() {}

  interface Reader {
    Chunk read(long offset, String version) throws Exception;
  }

  static final class Chunk {
    final long size;
    final String version;
    final long length;
    final String content;

    Chunk(long size, String version, long length, String content) {
      this.size = size;
      this.version = version;
      this.length = length;
      this.content = content;
    }
  }

  static void copy(long size, Reader reader, OutputStream output, LongConsumer progress) throws Exception {
    long offset = 0;
    String version = null;
    // 空文件也要读一次以确认文件存在。目标服务会在每次读取前后核对版本，
    // 收齐后不再请求文件末尾，否则此时断网会让已完整写入的文件也保存失败。
    do {
      Chunk chunk = reader.read(offset, version);
      if (version == null) {
        if (chunk.size < 0 || chunk.version.isEmpty()) throw new BridgeException("protocol", "电脑返回了无效的文件信息");
        if (chunk.size != size) throw new BridgeException("conflict", "文件大小已变化，请刷新文件列表后重试");
        version = chunk.version;
      }
      long expected = Math.min(NativeFileRules.DATA_CHUNK_BYTES, size - offset);
      if (!version.equals(chunk.version) || chunk.size != size || chunk.length != expected) {
        throw new BridgeException("conflict", "文件已变化，请重新下载");
      }
      if (expected > 0) {
        byte[] data = NativeFileRules.decodeChunk(chunk.content);
        if (data.length != expected) throw new BridgeException("protocol", "保存内容长度不一致");
        output.write(data);
      } else if (!chunk.content.isEmpty()) {
        throw new BridgeException("protocol", "保存内容长度不一致");
      }
      offset += expected;
      progress.accept(offset);
    } while (offset < size);
  }
}
