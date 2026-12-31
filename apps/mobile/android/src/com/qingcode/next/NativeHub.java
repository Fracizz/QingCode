package com.qingcode.next;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.security.MessageDigest;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import java.net.URL;
import java.util.HashSet;
import java.util.Set;

final class NativeHub {
  private final SecureStorage storage;
  private volatile JoinKeys joinKeys;

  private static final class JoinKeys {
    final String original;
    final String additional;
    final Set<String> targets = new HashSet<>();

    JoinKeys(String original, String additional) {
      this.original = original;
      this.additional = additional;
    }
  }

  NativeHub(SecureStorage storage) {
    this.storage = storage;
  }

  // First use without an administrator pin. Verify the system trust chain
  // and IP SAN before handing back the public leaf fingerprint.
  static JSONObject trustedCertificate(String host, int port) throws BridgeException {
    if (port < 1 || port > 65535 || !host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}") || !HubLogin.validHost(host)) {
      throw new BridgeException("bad_request", "Hub 短账号校验失败，请检查账号。");
    }
    try (Socket tcp = new Socket()) {
      tcp.connect(new InetSocketAddress(host, port), 8000);
      tcp.setSoTimeout(8000);
      SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
      try (SSLSocket tls = (SSLSocket) factory.createSocket(tcp, host, port, true)) {
        SSLParameters parameters = tls.getSSLParameters();
        parameters.setEndpointIdentificationAlgorithm("HTTPS");
        tls.setSSLParameters(parameters);
        tls.startHandshake();
        byte[] cert = tls.getSession().getPeerCertificates()[0].getEncoded();
        StringBuilder pin = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(cert)) {
          pin.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
        }
        return new JSONObject().put("fingerprint", pin.toString());
      }
    } catch (Exception failure) {
      throw new BridgeException("fingerprint", "无法验证 Hub 证书。自签名证书请填写管理员提供的完整指纹。");
    }
  }

  JSONObject login(Object code) throws Exception {
    if (readLogin() != null) throw new BridgeException("bad_request", "请先退出登录，再连接其他 Hub 账号。");
    String value = code instanceof String ? (String) code : "";
    int at = value.indexOf('@');
    String user = at > 0 && value.substring(0, at).matches("[a-z][a-z0-9_-]{0,39}") ? value.substring(0, at) : null;
    HubLogin next = null;
    try {
      if (user == null || value.equals(value.trim())) next = HubLogin.parse(value);
    } catch (BridgeException invalid) {
      if (user == null) throw invalid;
    }
    if (next != null) {
      try {
        devices(next, user);
      } catch (BridgeException error) {
        if (user == null || !"unauthorized".equals(error.code)) throw error;
        next = null;
      }
    }
    if (next == null) {
      HubLogin target = HubLogin.passwordTarget(value);
      int split = value.indexOf(':');
      JSONObject body = new JSONObject().put("user", user).put("password", value.substring(split + 1));
      String key = exchange(target, "/v1/password", body).optString("key", "");
      if (!key.matches("[A-Za-z0-9_-]{43}")) throw invalidResponse();
      value = value.substring(0, split + 1) + key;
      next = HubLogin.parse(value);
      devices(next, user);
    }
    saveLogin(value);
    return session(next);
  }

  JSONObject status() throws Exception {
    return session(readLogin());
  }

  JSONObject logout() throws Exception {
    saveLogin(null);
    joinKeys = null;
    return session(null);
  }

  JSONObject devices() throws Exception {
    return devices(requireLogin(), null);
  }

  JSONObject revoke(Object raw) throws Exception {
    if (!(raw instanceof String) || ((String) raw).trim().isEmpty() || ((String) raw).length() > 128) {
      throw new BridgeException("bad_request", "请选择有效的 Hub 设备。");
    }
    JSONObject result = exchange(requireLogin(), "/v1/revoke", new JSONObject().put("id", raw));
    if (!Boolean.TRUE.equals(result.opt("ok"))) throw invalidResponse();
    return new JSONObject().put("ok", true);
  }

  /** 向电脑证明本机持有同一个 Hub 登录码，登录 key 不交给页面。 */
  JSONObject proof(Object data) throws Exception {
    String key = requireLogin().key;
    String message = data instanceof String ? (String) data : null;
    JoinKeys keys = joinKeys;
    if (message != null && message.length() <= AccountRules.MAX_SIGN_BYTES && keys != null && key.equals(keys.original)) {
      String[] parts = message.split("\n", 3);
      if (parts.length == 3 && keys.targets.contains(parts[1])) key = keys.additional;
    }
    String proof = AccountRules.joinProof(key, message);
    if (proof == null) throw new BridgeException("bad_request", "只能证明加入申请");
    return new JSONObject().put("proof", proof);
  }

  private JSONObject devices(HubLogin login, String expectedUser) throws Exception {
    JSONObject response = exchange(login, "/v1/devices", null);
    String user = response.optString("account", "");
    if (expectedUser != null && response.has("account") && !expectedUser.equals(user)) {
      throw new BridgeException("unauthorized", "Hub 拒绝了访问请求。");
    }
    String additional = AccountRules.additionalJoinKey(login.key, user, response.optString("joinSalt", ""));
    JoinKeys keys = additional == null ? null : new JoinKeys(login.key, additional);
    JSONArray raw = response.optJSONArray("devices");
    if (raw == null) throw invalidResponse();
    JSONArray devices = new JSONArray();
    for (int i = 0; i < raw.length(); i++) {
      JSONObject row = raw.optJSONObject(i);
      if (row == null) throw invalidResponse();
      devices.put(device(row, login.key));
      if (keys != null && Boolean.TRUE.equals(row.opt("additional"))) keys.targets.add(row.getString("fingerprint"));
    }
    joinKeys = keys;
    JSONObject result = new JSONObject().put("devices", devices);
    if (response.has("account") && (user.isEmpty() || user.matches("[a-z][a-z0-9_-]{0,39}"))) {
      result.put("member", user);
    }
    return result;
  }

  private static JSONObject exchange(HubLogin login, String path, JSONObject body) throws BridgeException {
    Object result;
    try {
      result = PinnedHttps.exchangeJson(new URL("https://" + login.endpoint() + path),
        login.fingerprint, login.key, body);
    } catch (BridgeException error) {
      // Hub 的错误正文可能包含请求数据，桥上只回传固定的本地提示。
      switch (error.code) {
        case "unauthorized": throw new BridgeException("unauthorized", "Hub 拒绝了访问请求。");
        case "gateway": throw new BridgeException("gateway", "未找到该 Hub 记录。");
        case "protocol": throw invalidResponse();
        default: throw new BridgeException("server", "Hub 无法完成请求。");
      }
    } catch (SocketTimeoutException error) {
      throw new BridgeException("network", "等待 Hub 响应超时。");
    } catch (Exception error) {
      if (PinnedHttps.isFingerprintFailure(error)) {
        throw new BridgeException("fingerprint", "Hub 证书指纹与登录码不一致。");
      }
      throw new BridgeException("network", "无法连接到 Hub。");
    }
    if (!(result instanceof JSONObject)) throw invalidResponse();
    return (JSONObject) result;
  }

  private static JSONObject device(JSONObject row, String key) throws JSONException, BridgeException {
    String id = publicString(row, "id", 128, key);
    String name = publicString(row, "name", 255, key);
    String host = publicString(row, "host", 253, key);
    String fingerprint = publicString(row, "fingerprint", 64, key);
    Object online = row.opt("online");
    long port = integer(row, "port", 1, 65535);
    long lastSeenAt = integer(row, "lastSeenAt", 0, 8640000000000000L);
    long bytes = integer(row, "bytes", 0, 9007199254740991L);
    if (!HubLogin.validHost(host) || !HubLogin.validFingerprint(fingerprint) || !(online instanceof Boolean)) {
      throw invalidResponse();
    }
    // 只回传管理界面需要的字段，避免未知字段（包括任何设备密钥）进入页面。
    JSONObject result = new JSONObject().put("id", id).put("name", name).put("host", host)
      .put("port", port).put("fingerprint", fingerprint).put("online", online)
      .put("lastSeenAt", lastSeenAt).put("bytes", bytes);
    Object user = row.opt("user");
    if (user instanceof String && ((String) user).matches("[a-z][a-z0-9_-]{0,39}")) result.put("user", user);
    return result;
  }

  private static String publicString(JSONObject row, String field, int limit, String key) throws BridgeException {
    Object raw = row.opt(field);
    if (!(raw instanceof String)) throw invalidResponse();
    String value = (String) raw;
    if (value.isEmpty() || value.length() > limit || value.contains(key)) throw invalidResponse();
    return value;
  }

  private static long integer(JSONObject row, String field, long min, long max) throws BridgeException {
    Object raw = row.opt(field);
    if (!(raw instanceof Number)) throw invalidResponse();
    double value = ((Number) raw).doubleValue();
    if (!Double.isFinite(value) || value != Math.floor(value) || value < min || value > max) throw invalidResponse();
    return (long) value;
  }

  private HubLogin requireLogin() throws BridgeException {
    HubLogin login = readLogin();
    if (login == null) throw new BridgeException("unauthorized", "请先登录 QingCode Hub。");
    return login;
  }

  private HubLogin readLogin() throws BridgeException {
    try {
      String code = storage.getHubLogin();
      return code == null ? null : HubLogin.parse(code);
    } catch (Exception error) {
      throw new BridgeException("storage", "无法从系统凭据存储读取已保存的 Hub 登录信息。");
    }
  }

  private void saveLogin(String code) throws BridgeException {
    try {
      storage.setHubLogin(code);
    } catch (Exception error) {
      if (code == null) throw new BridgeException("storage", "无法移除已保存的 Hub 登录信息。");
      throw new BridgeException("storage", "无法在安全的系统凭据存储中保存 Hub 登录信息。");
    }
  }

  private static JSONObject session(HubLogin login) throws JSONException {
    JSONObject result = new JSONObject();
    if (login != null) result.put("endpoint", login.endpoint()).put("hubFingerprint", login.fingerprint);
    return result;
  }

  private static BridgeException invalidResponse() {
    return new BridgeException("protocol", "Hub 返回了无效响应。");
  }
}
