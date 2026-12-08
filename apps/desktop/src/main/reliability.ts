import { join } from 'node:path'
import { app, dialog, powerMonitor, powerSaveBlocker, type BrowserWindow } from 'electron'
import { t } from '@qn/protocol'
import { CrashLog } from './crashLog'
import { KeepAwake } from './keepAwake'
import { RendererReloadBreaker } from './restartGuard'


/** 崩溃记录写到 userData/logs/crash.log，每次启动共用一个实例以累计次数。 */
export function createCrashLog(): CrashLog {
  return new CrashLog(join(app.getPath('userData'), 'logs', 'crash.log'))
}

/** Electron 子进程（GPU、Utility 等）退出记录；干净退出不记。 */
export function registerChildProcessLogging(crashLog: CrashLog): void {
  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return
    crashLog.record({
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      ...(details.name || details.serviceName ? { name: details.name ?? details.serviceName ?? '' } : {}),
    })
  })
}

/**
 * 主窗口 renderer 崩溃自愈：自动重载，60 秒内最多 3 次；超过后停止重载并弹窗，
 * 用对话框而不是内置页面，避开导航白名单，也不依赖已崩溃的 renderer 来显示错误。
 */
export function installRendererRecovery(window: BrowserWindow, crashLog: CrashLog, isQuitting: () => boolean): void {
  const breaker = new RendererReloadBreaker()
  let dialogOpen = false
  const { webContents } = window

  const showBreakerDialog = (): void => {
    if (dialogOpen) return
    dialogOpen = true
    const options = {
      type: 'error' as const,
      title: 'QingCode Next',
      message: t('界面进程反复崩溃'),
      detail: t('界面进程在短时间内连续崩溃，已停止自动重载。后台会话不受影响，可重新加载界面再试。'),
      buttons: [t('重新加载'), t('退出 QingCode')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }
    const shown = !window.isDestroyed() && window.isVisible()
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options)
    void shown.then(({ response }) => {
      dialogOpen = false
      if (response === 0) {
        breaker.reset()
        if (!webContents.isDestroyed()) webContents.reload()
      } else {
        app.quit()
      }
    }, () => { dialogOpen = false })
  }

  webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || isQuitting()) return
    const allowed = breaker.allow()
    crashLog.record({
      type: 'renderer', reason: details.reason, exitCode: details.exitCode,
      action: allowed ? 'reload' : 'breaker-open',
    })
    if (allowed) {
      if (!webContents.isDestroyed()) webContents.reload()
    } else {
      showBreakerDialog()
    }
  })
  // 卡死只记录：Chromium 自己会在恢复时触发 responsive，是否强制结束交给用户。
  webContents.on('unresponsive', () => { crashLog.record({ type: 'renderer', reason: 'unresponsive' }) })
  webContents.on('responsive', () => { crashLog.record({ type: 'renderer', reason: 'responsive' }) })
}

export interface PowerHooks {
  /** 系统从休眠唤醒后通知 backend 立即检查连接。 */
  onResume(): void
}

/** 防休眠 + 唤醒通知。返回的 keepAwake 由调用方在窗口关闭、renderer 崩溃、退出时 release。 */
export function createPowerControl(hooks: PowerHooks): { keepAwake: KeepAwake<number>; registerResume(): void } {
  const keepAwake = new KeepAwake<number>({
    start: () => powerSaveBlocker.start('prevent-app-suspension'),
    stop: (id) => { powerSaveBlocker.stop(id) },
  })
  return {
    keepAwake,
    registerResume: () => { powerMonitor.on('resume', () => hooks.onResume()) },
  }
}
