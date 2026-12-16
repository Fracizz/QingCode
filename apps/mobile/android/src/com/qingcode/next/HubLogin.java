package com.qingcode.next;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

final class HubLogin {
  private static final String PREFIX = "qnhub://login?";
  private static final String SPACE = "[\\s\\p{Zs}\\u2028\\u2029\\uFEFF]";
  private static final Pattern INVALID_CODE = Pattern.compile(SPACE + "|#");
  private static final Pattern FINGERPRINT = Pattern.compile("[0-9a-f]{64}");
  private static final Pattern KEY = Pattern.compile("[A-Za-z0-9_-]{43}");
  private static final Pattern DOMAIN_LABEL = Pattern.compile("[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?");

  final String host;
  final int port;
  final String fingerprint;
  final String key;

  private HubLogin(String host, int port, String fingerprint, String key) {
    this.host = host;
    this.port = port;
    this.fingerprint = fingerprint;
    this.key = key;
  }

  static HubLogin parse(Object input) throws BridgeException {
    if (!(input instanceof String) || ((String) input).length() > 2048) throw invalidCode();
    String code = trim((String) input);
    if (!code.startsWith(PREFIX) || INVALID_CODE.matcher(code).find()) throw invalidCode();
    Map<String, String> fields = new HashMap<>();
    try {
      for (String field : code.substring(PREFIX.length()).split("&")) {
        if (field.isEmpty()) continue;
        int separator = field.indexOf('=');
        if (separator < 0) throw invalidCode();
        String name = URLDecoder.decode(field.substring(0, separator), "UTF-8");
        String value = URLDecoder.decode(field.substring(separator + 1), "UTF-8");
        if (fields.put(name, value) != null) throw invalidCode();
      }
    } catch (UnsupportedEncodingException | IllegalArgumentException error) {
      throw invalidCode();
    }
    String host = fields.get("host");
    String portText = fields.get("port");
    String fingerprint = fields.get("fp");
    String key = fields.get("key");
    if (fields.size() != 4 || !validHost(host) || portText == null || fingerprint == null ||
      !validFingerprint(fingerprint) || key == null || !KEY.matcher(key).matches() || host.contains(key)) {
      throw invalidCode();
    }
    portText = trim(portText);
    if (!portText.matches("[0-9]{1,5}")) throw invalidCode();
    int port = Integer.parseInt(portText);
    if (port < 1 || port > 65535) throw invalidCode();
    return new HubLogin(host.charAt(0) == '[' ? host.substring(1, host.length() - 1) : host,
      port, fingerprint, key);
  }

  String endpoint() {
    return (host.indexOf(':') >= 0 ? "[" + host + "]" : host) + ":" + port;
  }

  static boolean validFingerprint(String value) {
    return FINGERPRINT.matcher(value).matches();
  }

  static boolean validHost(String value) {
    if (value == null || value.isEmpty() || value.length() > 253) return false;
    if (value.indexOf(':') >= 0) {
      String address = value;
      if (value.startsWith("[") && value.endsWith("]")) address = value.substring(1, value.length() - 1);
      if (!address.matches("[0-9a-fA-F:.]+")) return false;
      if (address.indexOf('.') >= 0 && !address.substring(address.lastIndexOf(':') + 1)
        .matches("(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}")) return false;
      try {
        return new URI("https://[" + address + "]/").getHost() != null;
      } catch (URISyntaxException error) {
        return false;
      }
    }
    String[] labels = value.split("\\.", -1);
    boolean ipv4 = value.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}");
    for (String label : labels) {
      if (!DOMAIN_LABEL.matcher(label).matches() || (ipv4 && Integer.parseInt(label) > 255)) return false;
    }
    return true;
  }

  private static String trim(String value) {
    return value.replaceFirst("^" + SPACE + "+", "").replaceFirst(SPACE + "+$", "");
  }

  private static BridgeException invalidCode() {
    return new BridgeException("bad_request", "请输入有效的 QingCode Hub 登录码。");
  }
}
