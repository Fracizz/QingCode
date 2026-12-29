// @vitest-environment jsdom
import { saveBetaPreference } from './betaUpdates'
import { saveUpdateCheck, updateStatusText } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppUpdatesApi } from '../../../../shared/appUpdates'
import { AppUpdateDialog, checkForAppUpdates } from './AppUpdateDialog'

it('重新打开弹窗可接回下载，安装失败可用同一安装包重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let finishDownload!: (ok: boolean) => void
  const downloaded = new Promise<boolean>((resolve) => { finishDownload = resolve })
  let failInstall!: (result: 'launch-failed') => void
  const failed = new Promise<'launch-failed'>((resolve) => { failInstall = resolve })
  let reportDownload!: Parameters<AppUpdatesApi['download']>[2]
  let reportInstall!: Parameters<AppUpdatesApi['install']>[1]
  const updates = {
    cancel: vi.fn<AppUpdatesApi['cancel']>(),
    betaDefault: async () => false,
    check: vi.fn<AppUpdatesApi['check']>().mockResolvedValue({
      version: '0.1.0',
      notes: { zh: '升级说明' },
      assets: [{ source: 'GitHub', name: 'setup.exe', url: 'https://example.test/setup.exe', size: 1024 }],
    }),
    download: vi.fn<AppUpdatesApi['download']>().mockImplementation((_version, _source, report) => {
      reportDownload = report
      return downloaded
    }),
    install: vi.fn<AppUpdatesApi['install']>().mockImplementationOnce((_version, report) => {
      reportInstall = report
      return failed
    }).mockResolvedValueOnce('started'),
  } satisfies AppUpdatesApi
  vi.stubGlobal('qn', { platform: 'win32', updates })
  const button = (label: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === label)
  const click = async (label: string) => {
    const target = button(label)
    expect(target).toBeDefined()
    await act(() => target!.click())
  }
  const status = () => document.querySelector('[role="status"]')?.textContent

  try {
    saveBetaPreference(true)
    await act(() => root.render(<AppUpdateDialog ready />))
    expect(updates.check).toHaveBeenCalledWith(true)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('更新不会中断你的对话或正在运行的终端任务。')
    expect(document.querySelector('.qn-scroll')?.textContent).toContain('升级说明')
    expect(document.querySelector('.qn-scroll')?.textContent).not.toContain('更新不会中断')
    await click('下载更新')
    await act(() => reportDownload({ stage: 'downloading', received: 512, total: 1024 }))
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50')
    await click('后台下载')
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(() => checkForAppUpdates())
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50')
    await act(() => reportDownload({ stage: 'verifying' }))
    expect(status()).toBe('正在校验安装包…')
    await act(() => finishDownload(true))
    expect(status()).toBe('安装包已校验，可以安装')
    await click('稍后')
    await act(() => checkForAppUpdates())
    expect(updates.check).toHaveBeenCalledOnce()

    await click('安装并重启')
    expect(status()).toBe('正在检查安装包…')
    expect(document.querySelector('[aria-label="关闭"]')).toBeNull()
    await act(() => reportInstall('starting'))
    expect(status()).toBe('正在准备安装更新…')
    await act(() => failInstall('launch-failed'))
    expect(document.body.textContent).toContain('无法启动安装程序，请重试。')
    await click('安装并重启')
    expect(updates.install).toHaveBeenCalledTimes(2)
    expect(updates.download).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('关闭两项后启动与定时均不检查，手动检查仍可用', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const check = vi.fn().mockResolvedValue(null)
  vi.stubGlobal('qn', { platform: 'win32', updates: { check } })
  const root = createRoot(document.createElement('div'))
  try {
    sessionStorage.clear()
    saveUpdateCheck('startup', false)
    saveUpdateCheck('periodic', false)
    await act(() => root.render(<AppUpdateDialog ready />))
    await act(() => { vi.advanceTimersByTime(86_400_000) })
    expect(check).not.toHaveBeenCalled()
    saveBetaPreference(false)
    await act(() => checkForAppUpdates())
    expect(check).toHaveBeenCalledExactlyOnceWith(false)
    expect(document.body.textContent).toContain('当前已是最新版本。')
    expect(document.body.textContent).not.toContain('更新不会中断')
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
  }
})

it('下载中可改从另一来源下载，旧下载的结果和进度不再覆盖界面', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const runs: Array<{ source: string; report: Parameters<AppUpdatesApi['download']>[2]; finish: (ok: boolean | 'cancelled') => void }> = []
  const updates = {
    cancel: vi.fn<AppUpdatesApi['cancel']>(),
    betaDefault: async () => false,
    check: vi.fn<AppUpdatesApi['check']>().mockResolvedValue({
      version: '0.1.0',
      notes: { zh: '升级说明' },
      assets: [
        { source: 'GitHub', name: 'setup.exe', url: 'https://example.test/setup.exe', size: 1024 },
        { source: 'Gitee', name: 'setup.exe', url: 'https://example.test/gitee.exe', size: 1024 },
      ],
    }),
    download: vi.fn<AppUpdatesApi['download']>().mockImplementation((_version, source, report) =>
      new Promise((finish) => { runs.push({ source, report, finish }) })),
    install: vi.fn<AppUpdatesApi['install']>(),
  } satisfies AppUpdatesApi
  vi.stubGlobal('qn', { platform: 'win32', updates })
  const click = async (label: string) => {
    const target = [...document.querySelectorAll('button')].find((item) => item.textContent === label)
    expect(target).toBeDefined()
    await act(() => target!.click())
  }
  const status = () => document.querySelector('[role="status"]')?.textContent

  try {
    await act(() => root.render(<AppUpdateDialog ready />))
    await act(() => checkForAppUpdates())
    await click('GitHub')
    await click('下载更新')
    expect(status()).toBe('正在从 GitHub 下载')
    await click('改从 Gitee 下载')
    expect(runs.map((run) => run.source)).toEqual(['GitHub', 'Gitee'])
    await act(() => runs[0]!.report({ stage: 'downloading', received: 900, total: 1024 }))
    await act(() => runs[0]!.finish(false))
    expect(status()).toBe('正在从 Gitee 下载')
    expect(document.body.textContent).not.toContain('下载或校验更新失败')
    await click('取消下载')
    expect(updates.cancel).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('正在取消下载…')
    await act(() => runs[1]!.finish('cancelled'))
    expect(status()).toBeUndefined()
    expect(document.body.textContent).not.toContain('下载或校验更新失败')
    await click('下载更新')
    await act(() => runs[2]!.finish(true))
    expect(status()).toBe('安装包已校验，可以安装')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('启动检查失败静默重试一次，成功时刷新结果并恢复正常周期', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const check = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null)
  vi.stubGlobal('qn', { platform: 'win32', updates: { check } })
  const root = createRoot(document.createElement('div'))
  try {
    localStorage.clear()
    sessionStorage.clear()
    await act(() => root.render(<AppUpdateDialog ready />))
    expect(updateStatusText()).toContain('下次重试')
    expect(document.body.textContent).not.toContain('检查更新失败')
    await act(() => { vi.advanceTimersByTime(15 * 60_000) })
    expect(updateStatusText()).toContain('当前已是最新版本')
    expect(updateStatusText()).toContain('下次定期检查')
    await act(() => { vi.advanceTimersByTime(15 * 60_000) })
    expect(check).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
  }
})
