package com.qingcode.next;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.net.URL;
import java.util.Collections;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.net.ssl.HandshakeCompletedListener;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

final class HubIpRoute {
  private static final String SUFFIX = ".qnhub.invalid";
  private static final String OCTET = "(?:0|[1-9][0-9]{0,2})";
  private static final Pattern DEVICE_HOST = Pattern.compile(
    "[0-9a-f]{32}\\.(" + OCTET + "(?:\\." + OCTET + "){3})\\.qnhub\\.invalid");

  private HubIpRoute() {}

  static HttpsURLConnection open(URL target, SSLSocketFactory factory) throws IOException, BridgeException {
    String host = target.getHost();
    String path = target.getPath();
    if (path.equals("/probe") || path.equals("/pair") || path.equals("/rpc") || path.equals("/events")
      || AccountRules.requestPath(path)) {
      if (isDeviceHost(host)) {
        String ipv4 = hubAddress(host);
        // 一条连接同时保留实际拨号地址与设备 SNI；保留 URL 的端口和请求路径。
        URL dialUrl = new URL("https", ipv4, target.getPort(), target.getFile());
        HttpsURLConnection connection = (HttpsURLConnection) dialUrl.openConnection(Proxy.NO_PROXY);
        connection.setSSLSocketFactory(routed(target, factory));
        return connection;
      }
    }
    HttpsURLConnection connection = (HttpsURLConnection) target.openConnection();
    connection.setSSLSocketFactory(factory);
    return connection;
  }

  /**
   * 系统按工厂对象决定能否复用连接，需要复用的调用方先取得带设备名的工厂再反复传给 open。
   * 同一 Hub 上的设备共用 IP，不同设备须各用一个工厂。
   */
  static SSLSocketFactory routed(URL target, SSLSocketFactory factory) {
    return isDeviceHost(target.getHost()) && !(factory instanceof RouteSocketFactory)
      ? new RouteSocketFactory(factory, target.getHost()) : factory;
  }

  static String dialHost(String host) throws BridgeException {
    return isDeviceHost(host) ? hubAddress(host) : host;
  }

  private static boolean isDeviceHost(String host) {
    String lower = host.toLowerCase(Locale.ROOT);
    return lower.endsWith(SUFFIX) || lower.endsWith(SUFFIX + ".");
  }

  private static String hubAddress(String host) throws BridgeException {
    Matcher match = DEVICE_HOST.matcher(host);
    if (match.matches()) {
      String ipv4 = match.group(1);
      for (String octet : ipv4.split("\\.")) {
        if (Integer.parseInt(octet) > 255) throw invalidAddress();
      }
      return ipv4;
    }
    throw invalidAddress();
  }

  private static BridgeException invalidAddress() {
    return new BridgeException("bad_request", "Hub 设备地址格式不正确");
  }

  private static final class RouteSocketFactory extends SSLSocketFactory {
    private final SSLSocketFactory delegate;
    private final SNIHostName serverName;

    RouteSocketFactory(SSLSocketFactory delegate, String hostname) {
      this.delegate = delegate;
      this.serverName = new SNIHostName(hostname);
    }

    private Socket withServerName(Socket socket) {
      SSLSocket tls = (SSLSocket) socket;
      SSLParameters params = tls.getSSLParameters();
      params.setServerNames(Collections.singletonList(serverName));
      tls.setSSLParameters(params);
      return new RouteSocket(tls);
    }

    @Override public String[] getDefaultCipherSuites() { return delegate.getDefaultCipherSuites(); }
    @Override public String[] getSupportedCipherSuites() { return delegate.getSupportedCipherSuites(); }
    @Override public Socket createSocket() throws IOException { return withServerName(delegate.createSocket()); }
    @Override public Socket createSocket(Socket socket, String host, int port, boolean autoClose) throws IOException {
      return withServerName(delegate.createSocket(socket, serverName.getAsciiName(), port, autoClose));
    }
    @Override public Socket createSocket(String host, int port) throws IOException {
      return withServerName(delegate.createSocket(host, port));
    }
    @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
      return withServerName(delegate.createSocket(host, port, local, localPort));
    }
    @Override public Socket createSocket(InetAddress host, int port) throws IOException {
      return withServerName(delegate.createSocket(host, port));
    }
    @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort)
      throws IOException {
      return withServerName(delegate.createSocket(host, port, local, localPort));
    }
  }

  // Android 的 HTTPS 实现会按 URL 主机配置 TLS 扩展。此处保留底层 socket 的设备 SNI，使用 HTTP/1.1。
  // SSLSocket 默认的 setSSLParameters 只应用协议、密码套件与客户端认证参数。
  private static final class RouteSocket extends SSLSocket {
    private final SSLSocket delegate;

    RouteSocket(SSLSocket delegate) { this.delegate = delegate; }

    @Override public String[] getSupportedCipherSuites() { return delegate.getSupportedCipherSuites(); }
    @Override public String[] getEnabledCipherSuites() { return delegate.getEnabledCipherSuites(); }
    @Override public void setEnabledCipherSuites(String[] suites) { delegate.setEnabledCipherSuites(suites); }
    @Override public String[] getSupportedProtocols() { return delegate.getSupportedProtocols(); }
    @Override public String[] getEnabledProtocols() { return delegate.getEnabledProtocols(); }
    @Override public void setEnabledProtocols(String[] protocols) { delegate.setEnabledProtocols(protocols); }
    @Override public SSLSession getSession() { return delegate.getSession(); }
    @Override public void addHandshakeCompletedListener(HandshakeCompletedListener listener) {
      delegate.addHandshakeCompletedListener(listener);
    }
    @Override public void removeHandshakeCompletedListener(HandshakeCompletedListener listener) {
      delegate.removeHandshakeCompletedListener(listener);
    }
    @Override public void startHandshake() throws IOException { delegate.startHandshake(); }
    @Override public void setUseClientMode(boolean mode) { delegate.setUseClientMode(mode); }
    @Override public boolean getUseClientMode() { return delegate.getUseClientMode(); }
    @Override public void setNeedClientAuth(boolean need) { delegate.setNeedClientAuth(need); }
    @Override public boolean getNeedClientAuth() { return delegate.getNeedClientAuth(); }
    @Override public void setWantClientAuth(boolean want) { delegate.setWantClientAuth(want); }
    @Override public boolean getWantClientAuth() { return delegate.getWantClientAuth(); }
    @Override public void setEnableSessionCreation(boolean enabled) { delegate.setEnableSessionCreation(enabled); }
    @Override public boolean getEnableSessionCreation() { return delegate.getEnableSessionCreation(); }

    @Override public void connect(SocketAddress endpoint) throws IOException { delegate.connect(endpoint); }
    @Override public void connect(SocketAddress endpoint, int timeout) throws IOException {
      delegate.connect(endpoint, timeout);
    }
    @Override public void bind(SocketAddress endpoint) throws IOException { delegate.bind(endpoint); }
    @Override public InetAddress getInetAddress() { return delegate.getInetAddress(); }
    @Override public InetAddress getLocalAddress() { return delegate.getLocalAddress(); }
    @Override public int getPort() { return delegate.getPort(); }
    @Override public int getLocalPort() { return delegate.getLocalPort(); }
    @Override public SocketAddress getRemoteSocketAddress() { return delegate.getRemoteSocketAddress(); }
    @Override public SocketAddress getLocalSocketAddress() { return delegate.getLocalSocketAddress(); }
    @Override public InputStream getInputStream() throws IOException { return delegate.getInputStream(); }
    @Override public OutputStream getOutputStream() throws IOException { return delegate.getOutputStream(); }
    @Override public void setSoTimeout(int timeout) throws SocketException { delegate.setSoTimeout(timeout); }
    @Override public int getSoTimeout() throws SocketException { return delegate.getSoTimeout(); }
    @Override public void setTcpNoDelay(boolean enabled) throws SocketException { delegate.setTcpNoDelay(enabled); }
    @Override public boolean getTcpNoDelay() throws SocketException { return delegate.getTcpNoDelay(); }
    @Override public void shutdownInput() throws IOException { delegate.shutdownInput(); }
    @Override public void shutdownOutput() throws IOException { delegate.shutdownOutput(); }
    @Override public boolean isConnected() { return delegate.isConnected(); }
    @Override public boolean isBound() { return delegate.isBound(); }
    @Override public boolean isClosed() { return delegate.isClosed(); }
    @Override public boolean isInputShutdown() { return delegate.isInputShutdown(); }
    @Override public boolean isOutputShutdown() { return delegate.isOutputShutdown(); }
    @Override public void close() throws IOException { delegate.close(); }
  }
}
