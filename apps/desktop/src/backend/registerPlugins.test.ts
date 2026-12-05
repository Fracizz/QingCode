import { expect, it, vi } from 'vitest'
import { registerPluginMethods } from './registerPlugins'
import { BackendRouter } from './router'

function setup(download: (...args: never[]) => Promise<Buffer>) {
  const router = new BackendRouter()
  const manager = { request: vi.fn().mockResolvedValue({ platform: 'linux-x64', source: 'missing' }), manageToolPlugin: vi.fn() }
  registerPluginMethods(router, manager as never, '/tmp/qn-unused', download as never)
  return { router, manager }
}

it('下载阶段可取消：取消后不写入目标，且同一目标可再次安装', async () => {
  let started!: () => void
  const running = new Promise<void>((resolve) => { started = resolve })
  const download = vi.fn((_tool: string, _platform: string, _fetch: unknown, signal: AbortSignal) => new Promise<Buffer>((_, reject) => {
    started()
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'cancelled' })))
  }))
  const { router, manager } = setup(download as never)
  const install = router.invoke('plugins.installCcusage', { id: 'ssh-1' })
  const assertion = expect(install).rejects.toBeDefined()
  await running
  await expect(router.invoke('plugins.installCcusage', { id: 'ssh-1' })).rejects.toMatchObject({ code: 'busy' })
  await expect(router.invoke('plugins.cancelInstall', { id: 'ssh-1' })).resolves.toEqual({ cancelled: true })
  await assertion
  expect(manager.manageToolPlugin).not.toHaveBeenCalled()
  await expect(router.invoke('plugins.cancelInstall', { id: 'ssh-1' })).resolves.toEqual({ cancelled: false })
})
