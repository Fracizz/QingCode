package com.qingcode.next;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.net.ssl.SSLSocketFactory;

/**
 * 系统只在同一个 SSLSocketFactory 下复用 HTTPS 连接。按证书指纹和地址短期共用一个，探测、事件流和 RPC 不必各自握手。
 * 共用期从创建时算起，始终短于网关在 Keep-Alive 头里声明的空闲保留时间，不会把请求写进网关正要关闭的旧连接。
 */
final class PinnedFactories {
  /** 网关没有声明保留时间时使用。 */
  static final long REUSE_MS = 30_000;
  /** Hub 会断开空闲 2 分钟的转发，共用期不能超过它。 */
  static final long MAX_REUSE_MS = 95_000;
  private static final long CLOSE_MARGIN_MS = 15_000;
  private static final Pattern KEEP_ALIVE_TIMEOUT = Pattern.compile("(?:^|[,\\s])timeout=([0-9]{1,6})(?:$|[,\\s])");

  private static final class Entry {
    final SSLSocketFactory factory;
    final long createdAt;
    long reuseMs = REUSE_MS;

    Entry(SSLSocketFactory factory, long createdAt) {
      this.factory = factory;
      this.createdAt = createdAt;
    }
  }

  private final Map<String, Entry> entries = new HashMap<>();

  synchronized SSLSocketFactory get(String key, long nowMs, Callable<SSLSocketFactory> create) throws Exception {
    for (Iterator<Entry> all = entries.values().iterator(); all.hasNext();) {
      if (expired(all.next(), nowMs)) all.remove();
    }
    Entry entry = entries.get(key);
    if (entry == null) {
      entry = new Entry(create.call(), nowMs);
      entries.put(key, entry);
    }
    return entry.factory;
  }

  /** 是否已有可复用的一批连接。 */
  synchronized boolean contains(String key, long nowMs) {
    Entry entry = entries.get(key);
    return entry != null && !expired(entry, nowMs);
  }

  /** 按响应的 Keep-Alive 头调整共用期。旧版网关只保留 45 秒，新版更久。 */
  synchronized void keepAlive(String key, String header) {
    Entry entry = entries.get(key);
    Matcher match = entry == null || header == null ? null : KEEP_ALIVE_TIMEOUT.matcher(header);
    if (match == null || !match.find()) return;
    entry.reuseMs = Math.max(0, Math.min(MAX_REUSE_MS, Long.parseLong(match.group(1)) * 1000 - CLOSE_MARGIN_MS));
  }

  /** 换网后旧连接可能不报错也收不到回应，全部弃用。 */
  synchronized void clear() {
    entries.clear();
  }

  private static boolean expired(Entry entry, long nowMs) {
    long age = nowMs - entry.createdAt;
    return age < 0 || age >= entry.reuseMs;
  }

  /** 请求失败后不再使用这批连接，下一次从新连接开始。 */
  synchronized void drop(String key) {
    entries.remove(key);
  }
}
