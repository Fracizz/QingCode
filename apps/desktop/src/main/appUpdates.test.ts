import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { registerAppUpdates } from './appUpdates'

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  quit: vi.fn(),
  handle: vi.fn(),
  request: vi.fn(),
  spawn: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { getPath: mocks.getPath, getVersion: () => '0.0.3', isPackaged: true, quit: mocks.quit },
  ipcMain: { handle: mocks.handle },
  net: { request: mocks.request },
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))

it('启动检查只读取元数据，验证下载后才允许覆盖安装并重启', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qn-update-test-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  mocks.getPath.mockReturnValue(directory)
  const version = '0.0.4'
  const name = `QingCode-Next-${version}-x64.exe`
  const payload = Buffer.from('matching installer')
  const digest = createHash('sha256').update(payload).digest('hex')
  let packageBytes = Buffer.from('invalid  installer')
  const releaseUrl = `https://github.com/Fracizz/QingCode/releases/download/next-v${version}/${name}`
  const releaseBody = JSON.stringify([{ tag_name: `next-v${version}`, assets: [
    { name, browser_download_url: releaseUrl, digest: `sha256:${digest}`, size: payload.byteLength },
  ] }])
  mocks.request.mockImplementation(({ url }: { url: string }) => {
    const request = Object.assign(new EventEmitter(), {
      setHeader: vi.fn(), abort: vi.fn(), followRedirect: vi.fn(),
      end: () => queueMicrotask(() => {
        if (url === releaseUrl) request.emit('redirect', 302, 'GET', 'https://release-assets.githubusercontent.com/setup')
        if (url !== releaseUrl || request.followRedirect.mock.calls.length) {
          request.emit('response', Object.assign(Readable.from([url === releaseUrl ? packageBytes : Buffer.from(releaseBody)]),
            { statusCode: 200, headers: {} }))
        }
      }),
    })
    return request
  })
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  const mainFrame = {}
  const contents = { mainFrame, send: vi.fn(), isDestroyed: () => false }
  const invoke = (method: string, ...args: unknown[]) => mocks.handle.mock.calls
    .find(([name]) => name === method)![1]({ senderFrame: mainFrame }, ...args)

  try {
    registerAppUpdates(() => contents as never, false)
    expect(await invoke('updates:check')).toMatchObject({ version })
    expect(await invoke('updates:check')).toMatchObject({ version })
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(await invoke('updates:install', version)).toBe(false)
    await expect(invoke('updates:download', version, 'GitHub')).rejects.toThrow('integrity')
    expect(mocks.spawn).not.toHaveBeenCalled()

    packageBytes = payload
    expect(await invoke('updates:download', version, 'GitHub')).toBe(true)
    const file = join(directory, 'app-updates', name)
    expect(await readFile(file)).toEqual(payload)
    expect(contents.send).toHaveBeenLastCalledWith('updates:progress', { received: payload.length, total: payload.length })
    expect(await invoke('updates:install', version)).toBe(true)
    expect(mocks.spawn).toHaveBeenCalledWith(file, ['/S', '--updated', '--force-run'], expect.objectContaining({ detached: true }))
    await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledOnce())
  } finally {
    Object.defineProperty(process, 'platform', platform)
    await rm(directory, { recursive: true, force: true })
  }
})
