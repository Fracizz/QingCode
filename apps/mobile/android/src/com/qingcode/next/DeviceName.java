package com.qingcode.next;

import android.os.Build;

import java.lang.reflect.Method;

/** 本机机型，配对及后续请求用它在电脑的设备列表中标识这台手机。 */
final class DeviceName {
  // Build.MODEL 在国产手机上多为型号代码，市场名由各厂商写在自己的系统属性里。
  private static final String[] MARKET_NAME_PROPERTIES = {
    "ro.product.marketname",
    "ro.vendor.oplus.market.name",
    "ro.oppo.market.name",
    "ro.vivo.market.name",
    "ro.config.marketing_name",
  };
  private static final String VALUE = DeviceNameRules.choose(marketName(), Build.MANUFACTURER, Build.MODEL);
  static final String HEADER_VALUE = DeviceNameRules.headerValue(VALUE);

  private DeviceName() {}

  static String get() {
    return VALUE;
  }

  private static String marketName() {
    try {
      Method get = Class.forName("android.os.SystemProperties").getMethod("get", String.class);
      for (String property : MARKET_NAME_PROPERTIES) {
        Object value = get.invoke(null, property);
        if (value instanceof String && !((String) value).trim().isEmpty()) return (String) value;
      }
    } catch (ReflectiveOperationException | RuntimeException ignored) {
      // 系统不允许读取时退回公开的 Build 字段。
    }
    return null;
  }
}
