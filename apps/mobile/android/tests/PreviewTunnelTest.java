package com.qingcode.next;

import java.io.InputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import javax.net.ssl.*;

public final class PreviewTunnelTest {
  public static void main(String[] args) throws Exception {
    KeyStore store = KeyStore.getInstance("PKCS12");
    try (InputStream in = Files.newInputStream(Path.of(args[0]))) {
      store.load(in, "test-only".toCharArray());
    }
    KeyManagerFactory keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
    keys.init(store, "test-only".toCharArray());
    TrustManagerFactory trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    trust.init(store);
    SSLContext context = SSLContext.getInstance("TLS");
    context.init(keys.getKeyManagers(), trust.getTrustManagers(), null);
    try (SSLServerSocket server = (SSLServerSocket)context.getServerSocketFactory()
        .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
      server.setSoTimeout(4000);
      String name = "1234567890abcdef1234567890abcdef.127.0.0.1.qnhub.invalid";
      URL url = new URL("https", name, server.getLocalPort(), "/preview");
      String id = "f".repeat(64);
      int port;
      try (PreviewTunnel tunnel = new PreviewTunnel(url, HubIpRoute.routed(url, context.getSocketFactory()), id, "abc.localhost")) {
        port = Integer.parseInt(tunnel.authority.split(":")[1]);
        try (Socket bad = new Socket("127.0.0.1", port)) {
          bad.setSoTimeout(4000);
          bad.getOutputStream().write("GET / HTTP/1.1\r\nHost: other.localhost\r\n\r\n".getBytes());
          if (bad.getInputStream().read() != -1) throw new AssertionError("wrong host");
        }
        try (Socket page = new Socket("127.0.0.1", port)) {
          page.setSoTimeout(4000);
          String http = "GET /hmr HTTP/1.1\r\nHost: " + tunnel.authority + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
          page.getOutputStream().write(http.getBytes());
          try (SSLSocket peer = (SSLSocket)server.accept()) {
            peer.setSoTimeout(4000);
            peer.startHandshake();
            ExtendedSSLSession session = (ExtendedSSLSession)peer.getSession();
            if (!session.getRequestedServerNames().contains(new SNIHostName(name))) throw new AssertionError("SNI");
            StringBuilder header = new StringBuilder();
            while (!header.toString().endsWith("\r\n\r\n")) {
              int b = peer.getInputStream().read();
              if (b < 0 || header.length() > 4096) throw new AssertionError("upgrade missing");
              header.append((char)b);
            }
            if (!header.toString().contains("X-QingCode-Preview: " + id)) throw new AssertionError("missing key");
            peer.getOutputStream().write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: qn-preview\r\n\r\n".getBytes());
            if (!new String(peer.getInputStream().readNBytes(http.length()), StandardCharsets.US_ASCII).equals(http)) throw new AssertionError("HTTP");
            peer.getOutputStream().write(new byte[]{0, 1, 2});
            if (page.getInputStream().readNBytes(3)[2] != 2) throw new AssertionError("download");
            page.getOutputStream().write(new byte[]{3, 4, 5});
            if (peer.getInputStream().readNBytes(3)[2] != 5) throw new AssertionError("upload");
          }
        }
      }
      try (Socket ignored = new Socket("127.0.0.1", port)) {
        throw new AssertionError("listener not closed");
      } catch (java.net.ConnectException expected) {}
    }
    System.out.println("Preview tunnel TLS tests passed");
  }
}
