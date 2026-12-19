package com.qingcode.next;

import android.content.Context;
import android.os.PowerManager;
import android.os.SystemClock;

/** 只在原生下载服务工作时保持 CPU 运行，不点亮屏幕。每个服务独立持有，均在主线程操作。 */
final class DownloadWakeLock {
  // 覆盖 APK 的四分钟下载期限和后续校验。大文件仅在有写入进展时续期，卡死也会自动释放。
  private static final long TIMEOUT_MS = 5 * 60_000L;
  private PowerManager.WakeLock lock;
  private long renewAfter;

  void keepAwake(Context context) {
    long now = SystemClock.elapsedRealtime();
    if (now < renewAfter) return;
    renewAfter = now + 60_000L;
    try {
      if (lock == null) {
        PowerManager power = context.getSystemService(PowerManager.class);
        if (power == null) return;
        lock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "QingCode:Download");
        lock.setReferenceCounted(false);
      }
      lock.acquire(TIMEOUT_MS);
    } catch (SecurityException ignored) {
      // 个别系统限制后台唤醒时仍继续下载。
    }
  }

  void release() {
    if (lock != null && lock.isHeld()) lock.release();
    renewAfter = 0;
  }
}
