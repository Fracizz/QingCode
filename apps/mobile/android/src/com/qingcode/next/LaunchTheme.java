package com.qingcode.next;

import android.app.UiModeManager;
import android.content.Context;
import android.os.Build;

/** WebView 读到 localStorage 前，用上次同步的手选主题和当前日夜模式铺底。 */
final class LaunchTheme {
  private static final String THEME = "launch_theme";
  private static final String FOLLOW = "launch_follow_system_dark";

  private LaunchTheme() {}

  static int background(Context context) {
    var prefs = context.getSharedPreferences("app_preferences", Context.MODE_PRIVATE);
    String theme = prefs.getString(THEME, null);
    if (theme == null) return context.getColor(R.color.qn_background);
    if (prefs.getBoolean(FOLLOW, false) && !context.getResources().getBoolean(R.bool.qn_light_theme)) {
      return context.getColor(R.color.qn_dark);
    }
    return context.getColor(switch (theme) {
      case "light" -> R.color.qn_light;
      case "gray" -> R.color.qn_gray;
      default -> R.color.qn_dark;
    });
  }

  static void save(Context context, String theme, boolean followSystemDark) {
    if (!"light".equals(theme) && !"gray".equals(theme) && !"dark".equals(theme)) return;
    var prefs = context.getSharedPreferences("app_preferences", Context.MODE_PRIVATE);
    if (theme.equals(prefs.getString(THEME, null)) && followSystemDark == prefs.getBoolean(FOLLOW, false)) return;
    // Android 12 起系统在进程启动前绘制启动屏。跟随系统时取消应用的日夜覆盖。
    if (Build.VERSION.SDK_INT >= 31) {
      UiModeManager manager = context.getSystemService(UiModeManager.class);
      if (manager != null) {
        int mode = followSystemDark && !"dark".equals(theme) ? UiModeManager.MODE_NIGHT_AUTO
          : "light".equals(theme) ? UiModeManager.MODE_NIGHT_NO : UiModeManager.MODE_NIGHT_YES;
        manager.setApplicationNightMode(mode);
      }
    }
    prefs.edit().putString(THEME, theme).putBoolean(FOLLOW, followSystemDark).apply();
  }
}
