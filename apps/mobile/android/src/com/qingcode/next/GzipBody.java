package com.qingcode.next;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.zip.GZIPInputStream;

/** 按响应头解压正文。系统只对自己添加的 Accept-Encoding 自动解压，这里要自行处理。 */
final class GzipBody {
  private GzipBody() {}

  static InputStream open(InputStream raw, String encoding) throws IOException {
    if (raw == null || !"gzip".equalsIgnoreCase(encoding)) return raw;
    return new FilterInputStream(new GZIPInputStream(raw, 8192)) {
      // 解压流在结束前总报告还有数据，上层 Reader 会因此继续阻塞读取，已解出的事件行迟迟交不出去。
      @Override public int available() {
        return 0;
      }

      @Override public int read(byte[] buffer, int offset, int length) throws IOException {
        int count = super.read(buffer, offset, length);
        // 读掉分块传输的结尾，系统才会把连接留给下一次请求。
        if (count < 0) {
          byte[] rest = new byte[512];
          while (raw.read(rest) >= 0) { }
        }
        return count;
      }
    };
  }
}
