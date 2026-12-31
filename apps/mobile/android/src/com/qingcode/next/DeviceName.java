package com.qingcode.next;

import android.os.Build;

import java.lang.reflect.Method;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;

/** 本机机型，配对及后续请求用它在电脑的设备列表中标识这台手机。 */
final class DeviceName {
  private static final String VALUE = DeviceNameRules.choose(marketName(), Build.MANUFACTURER, Build.MODEL);
  static final String HEADER_VALUE = DeviceNameRules.headerValue(VALUE);

  private DeviceName() {}

  static String get() {
    return VALUE;
  }

  private static String marketName() {
    try {
      Method get = Class.forName("android.os.SystemProperties").getMethod("get", String.class);
      Set<String> properties = new LinkedHashSet<>();
      properties.add("ro.product.marketname");
      for (String name : new String[] { Build.BRAND, Build.MANUFACTURER }) {
        if (name == null) continue;
        String namespace = name.toLowerCase(Locale.ROOT);
        if (!namespace.matches("[a-z0-9_-]+")) continue;
        properties.add("ro.vendor." + namespace + ".market.name");
        properties.add("ro." + namespace + ".market.name");
      }
      properties.add("ro.config.marketing_name");
      for (String property : properties) {
        Object value = get.invoke(null, property);
        if (value instanceof String && !((String) value).trim().isEmpty()) return (String) value;
      }
    } catch (ReflectiveOperationException | RuntimeException ignored) {
      // 系统不允许读取时退回公开的 Build 字段。
    }
    return null;
  }
}
