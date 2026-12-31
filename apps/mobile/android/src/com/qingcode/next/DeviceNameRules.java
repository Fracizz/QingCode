package com.qingcode.next;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.Locale;

/** 机型名称的取舍与请求头编码，只依赖 JDK。 */
final class DeviceNameRules {
  private static final int MAX_LENGTH = 80;

  private DeviceNameRules() {}

  /** Prefer the system marketing name, then fall back to manufacturer and model. */
  static String choose(String marketName, String manufacturer, String model) {
    String market = clean(marketName);
    if (!market.isEmpty()) return market;
    String maker = clean(manufacturer);
    String code = clean(model);
    if (code.isEmpty()) return maker.isEmpty() ? "Android" : maker;
    if (maker.isEmpty() || code.toLowerCase(Locale.ROOT).startsWith(maker.toLowerCase(Locale.ROOT))) return code;
    return clean(maker + " " + code);
  }

  /** 请求头只能放 ASCII，按百分号编码，电脑网关用 decodeURIComponent 还原。 */
  static String headerValue(String name) {
    try {
      // 接收 Charset 的重载要求 Android 13，最低支持版本是 Android 8。
      return URLEncoder.encode(name, "UTF-8").replace("+", "%20");
    } catch (UnsupportedEncodingException error) {
      throw new AssertionError(error);
    }
  }

  private static String clean(String value) {
    if (value == null) return "";
    String text = value.replaceAll("[\\x00-\\x1f\\x7f]", " ").trim();
    if (text.length() <= MAX_LENGTH) return text;
    // 不截断代理对，否则编码后会出现替换字符。
    int end = Character.isHighSurrogate(text.charAt(MAX_LENGTH - 1)) ? MAX_LENGTH - 1 : MAX_LENGTH;
    return text.substring(0, end).trim();
  }
}
