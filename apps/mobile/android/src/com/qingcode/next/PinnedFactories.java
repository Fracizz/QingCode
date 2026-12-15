package com.qingcode.next;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.Callable;

import javax.net.ssl.SSLSocketFactory;

/**
 * 系统只在同一个 SSLSocketFactory 下复用 HTTPS 连接。按证书指纹和地址短期共用一个，连续的 RPC 不必每次重新握手。
 * 共用期短于电脑网关保留空闲连接的 45 秒，不会把请求写进网关正要关闭的旧连接，换网后也会很快换成新连接。
 */
final class PinnedFactories {
  static final long REUSE_MS = 30_000;

  private static final class Entry {
    final SSLSocketFactory factory;
    final long createdAt;

    Entry(SSLSocketFactory factory, long createdAt) {
      this.factory = factory;
      this.createdAt = createdAt;
    }
  }

  private final Map<String, Entry> entries = new HashMap<>();

  synchronized SSLSocketFactory get(String key, long nowMs, Callable<SSLSocketFactory> create) throws Exception {
    for (Iterator<Entry> all = entries.values().iterator(); all.hasNext();) {
      long age = nowMs - all.next().createdAt;
      if (age < 0 || age >= REUSE_MS) all.remove();
    }
    Entry entry = entries.get(key);
    if (entry == null) {
      entry = new Entry(create.call(), nowMs);
      entries.put(key, entry);
    }
    return entry.factory;
  }

  /** 请求失败后不再使用这批连接，下一次从新连接开始。 */
  synchronized void drop(String key) {
    entries.remove(key);
  }
}
