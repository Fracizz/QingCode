package com.qingcode.next;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** 每条浏览器连接各占一条端到端 TLS 流。升级完成后原样转发 HTTP 和 WebSocket。 */
final class PreviewTunnel implements Closeable {
  private final ServerSocket server;
  private final Set<Socket> sockets = ConcurrentHashMap.newKeySet();
  private final ExecutorService pool = Executors.newCachedThreadPool();
  private final URL target;
  private final SSLSocketFactory factory;
  private final String key;
  final String authority;

  PreviewTunnel(URL target, SSLSocketFactory factory, String key, String hostname) throws IOException {
    if (!key.matches("[a-f0-9]{64}")) throw new IOException("Invalid preview key");
    this.target = target;
    this.factory = factory;
    this.key = key;
    InetAddress loopback = InetAddress.getByName("127.0.0.1");
    ServerSocket listener;
    try {
      listener = new ServerSocket(20000 + Math.floorMod(hostname.hashCode(), 10000), 16, loopback);
    } catch (IOException unavailable) {
      listener = new ServerSocket(0, 16, loopback);
    }
    server = listener;
    authority = hostname + ":" + server.getLocalPort();
    pool.execute(this::listen);
  }

  private void listen() {
    while (!server.isClosed()) {
      try {
        Socket socket = server.accept();
        if (sockets.size() >= 32) { socket.close(); continue; }
        sockets.add(socket);
        if (server.isClosed()) { socket.close(); return; }
        pool.execute(() -> forward(socket));
      } catch (IOException | java.util.concurrent.RejectedExecutionException failure) {
        close();
        return;
      }
    }
  }

  private void forward(Socket client) {
    Socket wire = new Socket();
    sockets.add(wire);
    try (Socket local = client; Socket raw = wire) {
      if (server.isClosed()) return;
      // 先确认来自当前预览域名。浏览器的预连接不占用 Hub 上的连接名额。
      local.setSoTimeout(10000);
      InputStream request = local.getInputStream();
      byte[] header = readHeader(request, 32768);
      String text = new String(header, StandardCharsets.ISO_8859_1);
      if (!text.toLowerCase(java.util.Locale.ROOT).contains("\r\nhost: " + authority + "\r\n")) return;
      local.setSoTimeout(0);
      raw.connect(new InetSocketAddress(HubIpRoute.dialHost(target.getHost()), target.getPort()), 8000);
      try (SSLSocket tls = (SSLSocket) factory.createSocket(raw, target.getHost(), target.getPort(), true)) {
        tls.setSoTimeout(15000);
        tls.startHandshake();
        OutputStream out = tls.getOutputStream();
        out.write(("GET /preview HTTP/1.1\r\nHost: " + target.getAuthority()
          + "\r\nConnection: Upgrade\r\nUpgrade: qn-preview\r\nX-QingCode-Preview: " + key + "\r\n\r\n")
          .getBytes(StandardCharsets.US_ASCII));
        out.flush();
        InputStream in = tls.getInputStream();
        String result = new String(readHeader(in, 4096), StandardCharsets.US_ASCII);
        if (!result.startsWith("HTTP/1.1 101 ")) return;
        tls.setSoTimeout(0);
        out.write(header);
        pool.execute(() -> {
          try { copy(request, out); } catch (IOException ignored) {}
          finally { destroy(wire); }
        });
        copy(in, local.getOutputStream());
      }
    } catch (Exception ignored) {
      // 断网、拒绝转发、用户关闭均由浏览器处理为连接中断，不记录请求内容。
    } finally {
      sockets.remove(client);
      sockets.remove(wire);
    }
  }

  private static byte[] readHeader(InputStream input, int max) throws IOException {
    byte[] bytes = new byte[max];
    for (int i = 0; i < max; i++) {
      int b = input.read();
      if (b < 0) break;
      bytes[i] = (byte)b;
      if (i >= 3 && b == 10 && bytes[i-1] == 13 && bytes[i-2] == 10 && bytes[i-3] == 13) {
        return java.util.Arrays.copyOf(bytes, i + 1);
      }
    }
    throw new IOException("Invalid preview headers");
  }

  private static void copy(InputStream in, OutputStream out) throws IOException {
    byte[] buf = new byte[32768];
    int n;
    while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
  }

  private static void destroy(Closeable socket) {
    try { socket.close(); } catch (IOException ignored) {}
  }

  @Override public void close() {
    destroy(server);
    for (Socket socket : sockets) destroy(socket);
    pool.shutdownNow();
  }
}
