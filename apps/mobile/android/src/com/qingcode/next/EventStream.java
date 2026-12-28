package com.qingcode.next;

import org.json.JSONException;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import javax.net.ssl.HttpsURLConnection;

final class EventStream implements Runnable {
  interface Sink {
    void event(String stream, JSONObject event);
    void events(String stream, JSONArray events);
    void closed(String stream, String error, String reason);
  }

  // 历史回包最多占一个 16 MiB 协议帧，网关还会附加目标和事件字段。
  private static final int MAX_LINE_CHARS = 16 * 1024 * 1024 + 1024;
  private static final int MAX_BATCH_CHARS = 64 * 1024;
  private static final int MAX_BATCH_EVENTS = 32;
  private static final int BATCH_MS = 16;

  private final String id;
  private final HttpsURLConnection connection;
  private final Sink sink;
  private final ScheduledExecutorService scheduler;
  private final AtomicBoolean closed = new AtomicBoolean(false);
  private final AtomicLong lastData = new AtomicLong();
  private JSONArray batch = new JSONArray();
  private int batchChars;
  private ScheduledFuture<?> flushTimer;

  EventStream(String id, HttpsURLConnection connection, Sink sink, ScheduledExecutorService scheduler) {
    this.id = id;
    this.connection = connection;
    this.sink = sink;
    this.scheduler = scheduler;
  }

  void checkIdle(long now) {
    // 服务端每 20 秒发心跳；60 秒没有完整行说明链路已黑，主动断开让页面重连。
    long since = lastData.get();
    if (since != 0 && !closed.get() && now - since > 60000L) {
      stop("事件流 60 秒无数据，已断开", true, "heartbeat_timeout");
    }
  }

  void stop(String error, boolean notify) {
    stop(error, notify, "interrupted");
  }

  private void stop(String error, boolean notify, String reason) {
    if (closed.compareAndSet(false, true)) {
      try {
        connection.disconnect();
      } catch (RuntimeException ignored) {
        // disconnect 失败时 reader 仍会被中断，不影响最终关闭回调。
      }
      synchronized (this) {
        if (notify) {
          flush();
          sink.closed(id, error, reason);
        } else {
          if (flushTimer != null) flushTimer.cancel(false);
          flushTimer = null;
          batch = new JSONArray();
          batchChars = 0;
        }
      }
    }
  }

  @Override public void run() {
    if (closed.get()) return;
    lastData.set(System.currentTimeMillis());
    String error = null;
    String reason = "interrupted";
    InputStream input = null;
    try {
      input = PinnedHttps.body(connection);
      EventLines reader = new EventLines(new InputStreamReader(input, StandardCharsets.UTF_8), MAX_LINE_CHARS);
      while (!closed.get()) {
        String line = reader.next();
        if (line == null) {
          error = "事件流已断开";
          reason = "peer_closed";
          break;
        }
        lastData.set(System.currentTimeMillis());
        if (line.trim().isEmpty()) continue;
        receive(parseEvent(line), line.length());
      }
    } catch (InterruptedException error_) {
      Thread.currentThread().interrupt();
      error = null;
    } catch (Exception error_) {
      if (!closed.get()) error = "事件流已断开";
    } finally {
      if (input != null) {
        try {
          input.close();
        } catch (IOException ignored) {
          // 连接已由 stop() 负责断开。
        }
      }
      stop(error, true, reason);
    }
  }

  private synchronized void receive(JSONObject event, int chars) {
    if (closed.get()) return;
    JSONObject payload = event.optJSONObject("payload");
    JSONObject msg = payload == null ? null : payload.optJSONObject("msg");
    String method = msg == null ? "" : msg.optString("method");
    // 审批、请求回包、状态和分隔事件先冲刷之前的增量，再直接跨桥。
    boolean batchable = "codex.recv".equals(event.optString("name")) && !method.isEmpty()
      && msg != null && !msg.has("id")
      && (payload.optBoolean("replay") || method.endsWith("/delta") || method.endsWith("Delta"));
    if (!batchable || chars >= MAX_BATCH_CHARS) {
      flush();
      sink.event(id, event);
      return;
    }
    if (batchChars + chars > MAX_BATCH_CHARS) flush();
    batch.put(event);
    batchChars += chars;
    if (batch.length() >= MAX_BATCH_EVENTS) {
      flush();
    } else if (flushTimer == null) {
      try {
        flushTimer = scheduler.schedule(this::flush, BATCH_MS, TimeUnit.MILLISECONDS);
      } catch (RejectedExecutionException ignored) {
        flush();
      }
    }
  }

  private synchronized void flush() {
    if (flushTimer != null) flushTimer.cancel(false);
    flushTimer = null;
    if (batch.length() == 0) return;
    sink.events(id, batch);
    batch = new JSONArray();
    batchChars = 0;
  }

  private static JSONObject parseEvent(String line) {
    try {
      return new JSONObject(line);
    } catch (JSONException error) {
      try {
        return new JSONObject("{\"name\":\"error\",\"payload\":{\"message\":\"事件格式错误\"}}");
      } catch (JSONException ignored) {
        return new JSONObject();
      }
    }
  }
}
