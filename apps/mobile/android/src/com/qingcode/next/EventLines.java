package com.qingcode.next;

import java.io.IOException;
import java.io.Reader;

/** 分块读 NDJSON，在构造字符串时限制单帧大小。 */
final class EventLines {
  private final Reader reader;
  private final int limit;
  private final char[] chunk = new char[8192];
  private int position;
  private int length;

  EventLines(Reader reader, int limit) {
    this.reader = reader;
    this.limit = limit;
  }

  String next() throws IOException, InterruptedException {
    StringBuilder line = new StringBuilder();
    boolean sawAny = false;
    while (true) {
      if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
      if (position == length) {
        length = reader.read(chunk);
        position = 0;
        if (length < 0) {
          length = 0;
          return sawAny ? line.toString() : null;
        }
        if (length == 0) continue;
      }
      sawAny = true;
      int start = position;
      while (position < length && chunk[position] != '\n' && chunk[position] != '\r') position++;
      int count = position - start;
      if (count > limit - line.length()) throw new IOException("事件行过长");
      line.append(chunk, start, count);
      if (position < length && chunk[position++] == '\n') return line.toString();
    }
  }
}
