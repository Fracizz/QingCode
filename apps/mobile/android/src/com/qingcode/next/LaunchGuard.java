package com.qingcode.next;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

/** 只在主界面前台时记录启动；下载、通知和后台回收不算启动失败。 */
final class LaunchGuard {
  private static final int LIMIT = 2;
  private final SharedPreferences prefs;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final Runnable settled = this::settle;
  private int prior;
  private boolean counting;
  private boolean stable;
  private boolean visible;
  private boolean foreground;
  private volatile boolean safe;

  LaunchGuard(Context context) {
    prefs = context.getSharedPreferences("launch_guard", Context.MODE_PRIVATE);
    long version;
    try {
      var info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
      version = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    } catch (android.content.pm.PackageManager.NameNotFoundException ignored) {
      version = 0;
    }
    if (prefs.getLong("version", -1) != version) {
      prefs.edit().clear().putLong("version", version).commit();
    }
    prior = Math.min(LIMIT, prefs.getInt("attempts", 0));
    safe = prior >= LIMIT;
  }

  boolean safeMode() { return safe; }

  void foreground() {
    foreground = true;
    if (!safe && !counting && !stable) {
      // 必须先落盘再开始加载页面，进程退出时仍能读到这一笔。
      prefs.edit().putInt("attempts", prior + 1).commit();
      counting = true;
    }
    arm();
  }

  void visible() {
    visible = true;
    arm();
  }

  private void arm() {
    main.removeCallbacks(settled);
    if (foreground && visible && counting) main.postDelayed(settled, 5_000);
  }

  private void settle() {
    prior = 0;
    stable = true;
    counting = false;
    prefs.edit().putInt("attempts", 0).commit();
  }

  void background(boolean finishing) {
    foreground = false;
    main.removeCallbacks(settled);
    if (counting) {
      counting = false;
      if (finishing) prior = 0;
      prefs.edit().putInt("attempts", prior).commit();
    }
  }

  void rendererGone() {
    main.removeCallbacks(settled);
    // 崩溃后的 Activity 暂停不能回滚已落盘的启动记录。
    counting = false;
  }

  void openNormally() {
    safe = false;
    prior = 0;
    stable = false;
    visible = false;
    prefs.edit().putInt("attempts", 0).commit();
    if (foreground) foreground();
  }
}
