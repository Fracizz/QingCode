// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AppUpdateDialog, checkForAppUpdates } from './AppUpdateDialog'
import { callDevice } from '../client'
import { clearToasts, useToasts } from '../toast'

vi.mock('../native', () => ({ getWindowNativePort: () => ({}), NativeRequestError: Error }))
vi.mock('../client', () => ({ callDevice: vi.fn() }))
vi.mock('../../../../../packages/protocol/src/appUpdates', async (importOriginal) => ({
  ...await importOriginal<object>(),
  findAppUpdate: async () => ({
    version: '0.0.5-beta.70',
    notes: {},
    assets: [{ source: 'GitHub', name: 'update.apk', url: 'https://example.test/update.apk', size: 100 }],
  }),
}))

it('后台下载关闭弹层后，回到应用可以取原生进度和安装已校验的 APK', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let status: object | null = null
  const device = vi.mocked(callDevice).mockImplementation(async (method) => {
    if (method === 'updates.status') return { versionName: '0.0.5-beta.69' }
    if (method === 'updates.releaseDownload') {
      status = { state: 'running', version: '0.0.5-beta.70', received: 35, total: 100 }
      return status
    }
    if (method === 'updates.progress') return status
    if (method === 'updates.install') return { started: true }
    throw new Error(method)
  })
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === label)
    expect(button).toBeDefined()
    await act(() => button!.click())
  }
  try {
    await act(() => root.render(<AppUpdateDialog ready />))
    await click('从 GitHub 下载')
    expect(host.textContent).toContain('下载进度 35%')
    await click('后台下载')
    expect(host.querySelector('dialog')).toBeNull()

    status = { state: 'ready', version: '0.0.5-beta.70', received: 100, total: 100, id: 'verified-apk' }
    await act(() => { window.dispatchEvent(new Event('qn-resume')) })
    expect(useToasts.getState().items.at(-1)?.message).toContain('0.0.5-beta.70 已下载')
    await act(() => checkForAppUpdates())
    await click('安装 0.0.5-beta.70')
    expect(device).toHaveBeenCalledWith('updates.install', { id: 'verified-apk' }, 300_000)
    expect(device.mock.calls.filter(([method]) => method === 'updates.releaseDownload')).toHaveLength(1)
    expect(device.mock.calls.filter(([method]) => method === 'updates.status')).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
