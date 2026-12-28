package com.qingcode.next;

import android.os.SystemClock;

import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

final class PinnedHttps {
  static final String FINGERPRINT_HINT = "地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息";

  private static final String FINGERPRINT_MARKER = "QN_FINGERPRINT_MISMATCH";
  private static final int CONNECT_TIMEOUT_MS = 8000;
  private static final int READ_TIMEOUT_MS = 30000;
  // 探测的回应很小，迟迟不来说明复用的连接已失效或电脑已休眠。
  private static final int PROBE_READ_TIMEOUT_MS = 10000;
  private static final String EVENT_CLIENT_HEADER = "X-QingCode-Event-Client";
  private static final String DEVICE_NAME_HEADER = "X-QingCode-Device-Name";
  private static final int MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
  private static final int DEFAULT_PORT = 38500;

  // frp 会以任意域名/端口转发 TCP，身份只由证书指纹保证，主机名校验反而会误拒。
  private static final HostnameVerifier ANY_HOST = new HostnameVerifier() {
    @Override public boolean verify(String hostname, SSLSession session) {
      return true;
    }
  };

  private static final PinnedFactories FACTORIES = new PinnedFactories();

  private PinnedHttps() {}

  static URL url(JSONObject params, String path) throws Exception {
    String host = params.optString("host", "").trim();
    Object portValue = params.opt("port");
    boolean explicitPort = portValue != null && portValue != JSONObject.NULL
      && !String.valueOf(portValue).trim().isEmpty();
    int port = explicitPort ? parsePort(portValue) : DEFAULT_PORT;
    if (host.isEmpty()) throw new BridgeException("bad_request", "缺少电脑地址");
    if (host.length() > 253) throw new BridgeException("bad_request", "电脑地址过长");
    for (int i = 0; i < host.length(); i++) {
      char ch = host.charAt(i);
      if (!(Character.isLetterOrDigit(ch) || ch == '.' || ch == '-' || ch == '_'
        || ch == ':' || ch == '[' || ch == ']')) {
        throw new BridgeException("bad_request", "电脑地址格式不正确");
      }
    }

    if (host.startsWith("[")) {
      int close = host.indexOf(']');
      if (close <= 1) throw new BridgeException("bad_request", "IPv6 地址格式不正确");
      String tail = host.substring(close + 1);
      if (!tail.isEmpty()) {
        if (!tail.startsWith(":")) throw new BridgeException("bad_request", "IPv6 地址格式不正确");
        int embeddedPort = parsePort(tail.substring(1));
        if (!explicitPort) port = embeddedPort;
      }
      host = host.substring(0, close + 1);
    } else {
      int first = host.indexOf(':');
      int last = host.lastIndexOf(':');
      if (first >= 0 && first == last && isDigits(host.substring(first + 1))) {
        int embeddedPort = parsePort(host.substring(first + 1));
        if (!explicitPort) port = embeddedPort;
        host = host.substring(0, first);
      }
      // 裸 IPv6 交给 URL 时必须加方括号，否则会被误认为端口分隔符。
      if (host.indexOf(':') >= 0) host = "[" + host + "]";
    }
    return new URL("https://" + host + ":" + port + path);
  }

  /**
   * 已知指纹时沿用固定证书的共用连接，随后的事件流和 RPC 可以直接接着用。
   * measure 再在这条连接上请求一次，得到不含握手的单次往返耗时。
   */
  static JSONObject probe(URL target, String expected, boolean measure) throws Exception {
    if (expected == null) return probe(target);
    JSONObject info;
    try {
      info = pinnedProbe(target, expected);
    } catch (Exception error) {
      // 证书不符时改为采集，让页面得到实际指纹并提示重新配对。
      if (isFingerprintFailure(error)) return probe(target);
      throw error;
    }
    JSONObject result = probeResult(info, expected);
    if (measure) {
      long started = System.nanoTime();
      try {
        exchangeJson(target, expected, null, null);
        result.put("rttMs", (System.nanoTime() - started) / 1e6);
      } catch (Exception ignored) {
        // 首次探测已确认在线，测不到往返时由页面使用总耗时。
      }
    }
    return result;
  }

  private static JSONObject pinnedProbe(URL target, String fingerprint) throws Exception {
    boolean reused = FACTORIES.contains(sharedKey(target, fingerprint), SystemClock.elapsedRealtime());
    Object parsed;
    try {
      parsed = exchangeJson(target, fingerprint, null, null);
    } catch (IOException error) {
      // 旧连接可能刚被对端关闭。探测没有副作用，换新连接重试一次；超时不重试，避免等两遍。
      if (!reused || error instanceof SocketTimeoutException || isFingerprintFailure(error)) throw error;
      parsed = exchangeJson(target, fingerprint, null, null);
    }
    return parsed instanceof JSONObject ? (JSONObject) parsed : new JSONObject();
  }

  private static JSONObject probeResult(JSONObject info, String fingerprint) throws JSONException {
    JSONObject result = new JSONObject();
    result.put("fingerprint", fingerprint);
    result.put("name", info.optString("name", ""));
    result.put("version", info.optString("version", ""));
    if (info.has("desktopName")) result.put("desktopName", info.optString("desktopName", ""));
    if (info.has("protocol")) result.put("protocol", info.opt("protocol"));
    return result;
  }

  private static JSONObject probe(URL target) throws Exception {
    ProbeTrustManager recorder = new ProbeTrustManager();
    HttpsURLConnection connection = null;
    try {
      connection = open(target, recorder, null, "GET", false);
      ensureSuccess(connection);
      String text = readLimited(body(connection));
      Object parsed = unwrap(parseJson(text));
      JSONObject info = parsed instanceof JSONObject ? (JSONObject) parsed : new JSONObject();
      String fingerprint = recorder.fingerprint();
      if (fingerprint == null) fingerprint = fingerprintFromConnection(connection);
      if (fingerprint == null) {
        throw new BridgeException("network", "未能读取电脑证书指纹");
      }
      return probeResult(info, fingerprint);
    } finally {
      if (connection != null) connection.disconnect();
    }
  }

  static Object exchangeJson(URL target, String fingerprint, String token, JSONObject body) throws Exception {
    return exchangeJson(target, fingerprint, token, body, null);
  }

  /** eventClient 标明请求来自哪条页面事件流，网关据此只向该流补发回放。 */
  static Object exchangeJson(URL target, String fingerprint, String token, JSONObject body, String eventClient)
    throws Exception {
    return exchangeJson(target, fingerprint, token, body, eventClient, MAX_RESPONSE_BYTES);
  }

  /** maxBytes 限制解压后的响应正文，账户接口用比 RPC 更小的上限。 */
  static Object exchangeJson(URL target, String fingerprint, String token, JSONObject body, int maxBytes)
    throws Exception {
    return exchangeJson(target, fingerprint, token, body, null, maxBytes);
  }

  private static Object exchangeJson(URL target, String fingerprint, String token, JSONObject body,
    String eventClient, int maxBytes) throws Exception {
    HttpsURLConnection connection = null;
    // 发往电脑网关的探测、RPC 和账户请求复用连接，配对与 Hub 管理请求仍各用各的。
    String path = target.getPath();
    boolean reusable = "/rpc".equals(path) || "/probe".equals(path) || AccountRules.requestPath(path);
    boolean keep = false;
    try {
      SSLSocketFactory factory = reusable ? sharedFactory(target, fingerprint)
        : socketFactory(new PinnedTrustManager(fingerprint));
      connection = open(target, factory, token, body == null ? "GET" : "POST", false, eventClient);
      if (body != null) {
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(payload.length);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        OutputStream output = connection.getOutputStream();
        try {
          output.write(payload);
        } finally {
          output.close();
        }
      }
      ensureSuccess(connection, maxBytes);
      String text = readLimited(body(connection), maxBytes);
      // 响应已读完，连接交还系统留给下一次 RPC；disconnect 会直接关闭它。
      keep = reusable;
      if (keep) FACTORIES.keepAlive(sharedKey(target, fingerprint), connection.getHeaderField("Keep-Alive"));
      return unwrap(parseJson(text));
    } finally {
      if (!keep) {
        if (connection != null) connection.disconnect();
        if (reusable) FACTORIES.drop(sharedKey(target, fingerprint));
      }
    }
  }

  static HttpsURLConnection openEvents(URL target, String fingerprint, String token, String eventClient)
    throws Exception {
    HttpsURLConnection connection = prepareEvents(target, fingerprint, token, eventClient);
    boolean ok = false;
    try {
      connectEvents(connection, target, fingerprint);
      ok = true;
      return connection;
    } finally {
      if (!ok) connection.disconnect();
    }
  }

  /** 发出事件流请求并核对状态。失败后弃用这批共用连接，下一次重连从新连接开始。 */
  static void connectEvents(HttpsURLConnection connection, URL target, String fingerprint) throws Exception {
    boolean ok = false;
    try {
      ensureSuccess(connection);
      ok = true;
    } finally {
      if (!ok) FACTORIES.drop(sharedKey(target, fingerprint));
    }
  }

  /** 换网后调用，之后的请求都从新连接开始。 */
  static void forgetConnections() {
    FACTORIES.clear();
  }

  private static String sharedKey(URL target, String fingerprint) {
    return fingerprint + ' ' + target.getAuthority();
  }

  static SSLSocketFactory previewFactory(URL target, String fingerprint) throws Exception {
    return HubIpRoute.routed(target, socketFactory(new PinnedTrustManager(fingerprint)));
  }

  private static SSLSocketFactory sharedFactory(URL target, String fingerprint) throws Exception {
    return FACTORIES.get(sharedKey(target, fingerprint), SystemClock.elapsedRealtime(),
      () -> HubIpRoute.routed(target, socketFactory(new PinnedTrustManager(fingerprint))));
  }

  static HttpsURLConnection prepareEvents(URL target, String fingerprint, String token, String eventClient)
    throws Exception {
    return open(target, sharedFactory(target, fingerprint), token, "GET", true, eventClient);
  }

  static boolean isFingerprintFailure(Throwable error) {
    Throwable current = error;
    for (int depth = 0; current != null && depth < 12; depth++) {
      if (current instanceof FingerprintMismatchException) return true;
      String message = current.getMessage();
      if (message != null && message.contains(FINGERPRINT_MARKER)) return true;
      if (current.getCause() == current) break;
      current = current.getCause();
    }
    return false;
  }

  private static HttpsURLConnection open(URL target, X509TrustManager trustManager, String token,
    String method, boolean events) throws Exception {
    return open(target, trustManager, token, method, events, null);
  }

  private static HttpsURLConnection open(URL target, X509TrustManager trustManager, String token,
    String method, boolean events, String eventClient) throws Exception {
    return open(target, socketFactory(trustManager), token, method, events, eventClient);
  }

  private static SSLSocketFactory socketFactory(X509TrustManager trustManager) throws Exception {
    SSLContext context = SSLContext.getInstance("TLS");
    context.init(null, new TrustManager[] { trustManager }, null);
    return context.getSocketFactory();
  }

  private static HttpsURLConnection open(URL target, SSLSocketFactory factory, String token,
    String method, boolean events, String eventClient) throws Exception {
    HttpsURLConnection connection = HubIpRoute.open(target, factory);
    connection.setHostnameVerifier(ANY_HOST);
    connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
    // 网关每 20 秒发心跳，事件流也应有读超时，避免握手卡住或换网后一直等不到数据。
    connection.setReadTimeout("/probe".equals(target.getPath()) ? PROBE_READ_TIMEOUT_MS : READ_TIMEOUT_MS);
    connection.setInstanceFollowRedirects(false);
    connection.setUseCaches(false);
    connection.setRequestMethod(method);
    connection.setRequestProperty("Accept", events ? "application/x-ndjson" : "application/json");
    connection.setRequestProperty("Accept-Encoding", "gzip");
    connection.setRequestProperty("User-Agent", "QingCodeNextAndroid");
    if (token != null && !token.isEmpty()) {
      validateHeaderValue(token);
      connection.setRequestProperty("Authorization", "Bearer " + token);
      // 只告诉已配对的电脑。Hub 管理接口也走这里，不附带机型。
      String path = target.getPath();
      if ("/rpc".equals(path) || "/events".equals(path)) {
        connection.setRequestProperty(DEVICE_NAME_HEADER, DeviceName.HEADER_VALUE);
      }
    }
    if (eventClient != null && !eventClient.isEmpty()) {
      validateHeaderValue(eventClient);
      connection.setRequestProperty(EVENT_CLIENT_HEADER, eventClient);
    }
    return connection;
  }

  private static void validateHeaderValue(String value) throws BridgeException {
    for (int i = 0; i < value.length(); i++) {
      char ch = value.charAt(i);
      if (ch < 0x20 || ch == 0x7f) {
        throw new BridgeException("bad_request", "令牌格式不正确");
      }
    }
  }

  private static int parsePort(Object raw) throws BridgeException {
    int port;
    try {
      if (raw instanceof Number) {
        port = ((Number) raw).intValue();
      } else {
        port = Integer.parseInt(String.valueOf(raw).trim());
      }
    } catch (NumberFormatException error) {
      throw new BridgeException("bad_request", "端口格式不正确");
    }
    if (port < 1 || port > 65535) throw new BridgeException("bad_request", "端口超出范围");
    return port;
  }

  private static boolean isDigits(String value) {
    if (value.isEmpty()) return false;
    for (int i = 0; i < value.length(); i++) {
      if (!Character.isDigit(value.charAt(i))) return false;
    }
    return true;
  }

  private static void ensureSuccess(HttpsURLConnection connection) throws Exception {
    ensureSuccess(connection, MAX_RESPONSE_BYTES);
  }

  private static void ensureSuccess(HttpsURLConnection connection, int maxBytes) throws Exception {
    int status = connection.getResponseCode();
    if (status < 200 || status >= 300) {
      String text = readLimited(GzipBody.open(connection.getErrorStream(), connection.getContentEncoding()), maxBytes);
      throw httpFailure(status, text);
    }
  }

  /** 电脑网关会压缩较大的响应和事件流，统一从这里取解压后的正文。 */
  static InputStream body(HttpsURLConnection connection) throws java.io.IOException {
    return GzipBody.open(connection.getInputStream(), connection.getContentEncoding());
  }

  private static String readLimited(InputStream stream) throws Exception {
    return readLimited(stream, MAX_RESPONSE_BYTES);
  }

  private static String readLimited(InputStream stream, int maxBytes) throws Exception {
    if (stream == null) return "";
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buffer = new byte[8192];
    int total = 0;
    try (InputStream input = stream) {
      int count;
      while ((count = input.read(buffer)) != -1) {
        total += count;
        if (total > maxBytes) {
          throw new BridgeException("protocol", "电脑返回的数据过大");
        }
        out.write(buffer, 0, count);
      }
    }
    return new String(out.toByteArray(), StandardCharsets.UTF_8);
  }

  private static Object parseJson(String text) throws BridgeException {
    if (text.trim().isEmpty()) return new JSONObject();
    try {
      return new JSONTokener(text).nextValue();
    } catch (JSONException error) {
      throw new BridgeException("protocol", "电脑返回的数据格式不正确");
    }
  }

  private static Object unwrap(Object parsed) throws BridgeException {
    if (!(parsed instanceof JSONObject)) return parsed;
    JSONObject object = (JSONObject) parsed;
    if (object.has("ok")) {
      if (!object.optBoolean("ok", false)) throw serverError(object, 0);
      if (object.has("result")) {
        Object result = object.opt("result");
        return result == null ? JSONObject.NULL : result;
      }
      return object;
    }
    if (object.has("error") && !object.isNull("error")) throw serverError(object, 0);
    return object;
  }

  private static BridgeException httpFailure(int status, String text) {
    if (text != null && !text.trim().isEmpty()) {
      try {
        Object parsed = new JSONTokener(text).nextValue();
        if (parsed instanceof JSONObject) return serverError((JSONObject) parsed, status);
      } catch (JSONException ignored) {
        // 非 JSON 错误正文只映射为通用状态码，避免把原始正文回显给页面。
      }
    }
    return new BridgeException(defaultCode(status), statusMessage(status));
  }

  private static BridgeException serverError(JSONObject object, int status) {
    String code = cleanCode(object.optString("code", ""));
    String message = "";
    Object error = object.opt("error");
    if (error instanceof JSONObject) {
      JSONObject details = (JSONObject) error;
      if (code.isEmpty()) code = cleanCode(details.optString("code", ""));
      message = clean(details.optString("message", ""));
    } else if (error instanceof String) {
      message = clean((String) error);
    } else if (error != null && error != JSONObject.NULL) {
      message = clean(error.toString());
    }
    if (message.isEmpty()) message = clean(object.optString("message", ""));
    if (code.isEmpty() || object.optBoolean("revoked", false)) code = defaultCode(status);
    if (message.isEmpty()) message = statusMessage(status);
    return new BridgeException(code, message);
  }

  private static String defaultCode(int status) {
    if (status == 401 || status == 403) return "unauthorized";
    if (status == 404) return "gateway";
    return "server";
  }

  private static String statusMessage(int status) {
    if (status == 401 || status == 403) return "连接未被电脑授权，请重新配对";
    if (status == 404) return "电脑端手机网关未开启或版本不匹配";
    if (status >= 500) return "电脑端手机网关出错";
    if (status > 0) return "电脑返回 HTTP " + status;
    return "电脑拒绝了请求";
  }

  private static String clean(String value) {
    StringBuilder out = new StringBuilder();
    if (value == null) return "";
    for (int i = 0; i < value.length() && out.length() < 300; i++) {
      char ch = value.charAt(i);
      out.append(ch < 0x20 || ch == 0x7f ? ' ' : ch);
    }
    return out.toString().trim();
  }

  private static String cleanCode(String value) {
    String cleaned = clean(value);
    if (cleaned.length() > 64) return cleaned.substring(0, 64);
    return cleaned;
  }

  private static String fingerprintFromConnection(HttpsURLConnection connection) {
    try {
      Certificate[] chain = connection.getServerCertificates();
      if (chain.length == 0 || !(chain[0] instanceof X509Certificate)) return null;
      return Fingerprints.sha256Hex(((X509Certificate) chain[0]).getEncoded());
    } catch (Exception ignored) {
      return null;
    }
  }

  // probe 阶段只采集指纹，不发送 token / 配对密码；不校验证书链以便读取自签名证书。
  private static final class ProbeTrustManager implements X509TrustManager {
    private volatile String fingerprint;

    @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}

    @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
      throws CertificateException {
      if (chain == null || chain.length == 0) return;
      try {
        fingerprint = Fingerprints.sha256Hex(chain[0].getEncoded());
      } catch (Exception error) {
        throw new CertificateException("证书指纹计算失败");
      }
    }

    @Override public X509Certificate[] getAcceptedIssuers() {
      return new X509Certificate[0];
    }

    String fingerprint() {
      return fingerprint;
    }
  }

  private static final class PinnedTrustManager implements X509TrustManager {
    private final String expected;

    PinnedTrustManager(String expected) {
      this.expected = expected.toLowerCase(Locale.ROOT);
    }

    @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
      throws CertificateException {
      throw new CertificateException("客户端证书不受支持");
    }

    @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
      throws CertificateException {
      if (chain == null || chain.length == 0) {
        throw new CertificateException("服务器未提供证书");
      }
      String actual;
      try {
        actual = Fingerprints.sha256Hex(chain[0].getEncoded());
      } catch (Exception error) {
        throw new CertificateException("证书指纹计算失败");
      }
      if (!expected.equals(actual)) throw new FingerprintMismatchException();
    }

    @Override public X509Certificate[] getAcceptedIssuers() {
      return new X509Certificate[0];
    }
  }

  private static final class FingerprintMismatchException extends CertificateException {
    private static final long serialVersionUID = 1L;

    FingerprintMismatchException() {
      super(FINGERPRINT_MARKER);
    }
  }
}
