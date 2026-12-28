package com.qingcode.next;

import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsExchange;
import com.sun.net.httpserver.HttpsServer;

import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.ExtendedSSLSession;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SNIServerName;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;

public final class HubIpRouteTest {
  private static final String DEVICE = "0123456789abcdef0123456789abcdef";
  private static final String IP = "127.0.0.1";
  private static final String ROUTE = DEVICE + "." + IP + ".qnhub.invalid";

  private static final HostnameVerifier ANY_HOST = (host, session) -> true;

  public static void main(String[] args) throws Exception {
    char[] password = "test-only".toCharArray();
    KeyStore store = KeyStore.getInstance("PKCS12");
    try (InputStream input = Files.newInputStream(Path.of(args[0]))) {
      store.load(input, password);
    }
    KeyManagerFactory keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
    keys.init(store, password);
    TrustManagerFactory trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    trust.init(store);
    SSLContext serverContext = SSLContext.getInstance("TLS");
    serverContext.init(keys.getKeyManagers(), null, null);
    AtomicInteger requests = new AtomicInteger();
    Set<Integer> clientPorts = ConcurrentHashMap.newKeySet();
    HttpsServer server = HttpsServer.create(new InetSocketAddress(IP, 0), 0);
    server.setHttpsConfigurator(new HttpsConfigurator(serverContext));
    server.createContext("/", exchange -> {
      try (exchange) {
        requests.incrementAndGet();
        clientPorts.add(exchange.getRemoteAddress().getPort());
        ExtendedSSLSession session = (ExtendedSSLSession) ((HttpsExchange) exchange).getSSLSession();
        List<SNIServerName> names = session.getRequestedServerNames();
        String name = names.isEmpty() ? "" : ((SNIHostName) names.get(0)).getAsciiName();
        byte[] response = (name + " " + exchange.getRequestURI()).getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
      }
    });
    server.start();
    int port = server.getAddress().getPort();
    try {
      for (String path : List.of("/probe", "/pair", "/rpc", "/events",
        "/account/enroll", "/account/challenge", "/account/login", "/account/roster")) {
        URL url = new URL("https", ROUTE, port, path + "?example=1");
        check((ROUTE + " " + path + "?example=1").equals(request(url, context(trust))), "missing device SNI");
      }
      String control = request(new URL("https", IP, port, "/v1/devices"), context(trust));
      check(" /v1/devices".equals(control), "numeric control request sent SNI: " + control);
      for (String invalid : List.of(DEVICE + ".127.0.0.256.qnhub.invalid", ROUTE + ".",
        "x" + ROUTE, DEVICE.toUpperCase(java.util.Locale.ROOT) + ROUTE.substring(DEVICE.length()))) {
        try {
          request(new URL("https", invalid, port, "/probe"), context(trust));
          throw new AssertionError("malformed device address accepted");
        } catch (BridgeException expected) {
          check("bad_request".equals(expected.code), "wrong error for malformed address");
        }
      }
      try {
        request(new URL("https", ROUTE, port, "/rpc"), SSLContext.getDefault());
        throw new AssertionError("untrusted device accepted");
      } catch (SSLHandshakeException expected) {
        check(requests.get() == 9, "HTTP sent before certificate verification");
      }
      clientPorts.clear();
      PinnedFactories factories = new PinnedFactories();
      URL rpc = new URL("https", ROUTE, port, "/rpc");
      URL other = new URL("https", "f" + ROUTE.substring(1), port, "/rpc");
      for (int i = 0; i < 3; i++) request(rpc, factories.get("rpc", i,
        () -> HubIpRoute.routed(rpc, context(trust).getSocketFactory())), true);
      check(clientPorts.size() == 1, "sequential RPCs opened " + clientPorts.size() + " connections");
      String name = request(other, factories.get("other", 3,
        () -> HubIpRoute.routed(other, context(trust).getSocketFactory())), true);
      check(name.startsWith("f" + ROUTE.substring(1)) && clientPorts.size() == 2, "devices on one Hub shared a connection");
      request(rpc, factories.get("rpc", PinnedFactories.REUSE_MS,
        () -> HubIpRoute.routed(rpc, context(trust).getSocketFactory())), true);
      check(clientPorts.size() == 3, "expired factory reused a connection");
      factories.drop("rpc");
      request(rpc, factories.get("rpc", PinnedFactories.REUSE_MS,
        () -> HubIpRoute.routed(rpc, context(trust).getSocketFactory())), true);
      check(clientPorts.size() == 4, "failed connection reused");
      factories.keepAlive("rpc", "timeout=110, max=100");
      long opened = PinnedFactories.REUSE_MS;
      URL probe = new URL("https", ROUTE, port, "/probe");
      URL events = new URL("https", ROUTE, port, "/events");
      for (URL url : List.of(probe, events, rpc)) request(url, factories.get("rpc", opened + PinnedFactories.MAX_REUSE_MS - 1,
        () -> { throw new AssertionError("connection dropped before the gateway limit"); }), true);
      check(clientPorts.size() == 4, "probe, events and RPC did not share a connection");
      check(!factories.contains("rpc", opened + PinnedFactories.MAX_REUSE_MS), "reuse outlived the Hub idle limit");
      factories.keepAlive("rpc", "timeout=45");
      check(factories.contains("rpc", opened + 29_999) && !factories.contains("rpc", opened + 30_000), "old gateway limit ignored");
      factories.keepAlive("rpc", "timeout=5");
      check(!factories.contains("rpc", opened), "short gateway limit ignored");
      factories.keepAlive("rpc", "timeout=110");
      factories.clear();
      check(!factories.contains("rpc", opened), "connection survived a network change");
      System.out.println("Hub IPv4 route TLS tests passed");
    } finally {
      server.stop(0);
    }
  }

  private static SSLContext context(TrustManagerFactory trust) throws Exception {
    SSLContext context = SSLContext.getInstance("TLS");
    context.init(null, trust.getTrustManagers(), null);
    return context;
  }

  private static String request(URL url, SSLContext context) throws Exception {
    return request(url, context.getSocketFactory(), false);
  }

  private static String request(URL url, SSLSocketFactory factory, boolean keep) throws Exception {
    HttpsURLConnection connection = HubIpRoute.open(url, factory);
    connection.setHostnameVerifier(ANY_HOST);
    connection.setConnectTimeout(3000);
    connection.setReadTimeout(3000);
    connection.setRequestProperty("Authorization", "Bearer test-only");
    try (InputStream input = connection.getInputStream()) {
      return new String(input.readAllBytes(), StandardCharsets.UTF_8);
    } finally {
      if (!keep) connection.disconnect();
    }
  }

  private static void check(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }
}
