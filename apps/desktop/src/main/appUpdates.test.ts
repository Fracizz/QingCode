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
    expect(mocks.request.mock.calls.map(([request]) => request.url)).toEqual([
      'https://api.github.com/repos/Fracizz/QingCode/releases?per_page=100',
      'https://gitee.com/api/v5/repos/FrancizTest_admin/qing-code/releases?per_page=100',
    ])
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

it('按顺序合并 Gitee 安装包分片，校验不通过时无法安装', async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('__QN_GITEE_RELEASE_REPOSITORY__', 'qingcode/next')
  const { registerAppUpdates: register } = await import('./appUpdates')
  const directory = await mkdtemp(join(tmpdir(), 'qn-split-update-test-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  mocks.getPath.mockReturnValue(directory)

  const version = '0.0.4'
  const name = `QingCode-Next-${version}-x64.exe`
  const base = `https://gitee.com/qingcode/next/releases/download/next-v${version}/`
  const first = Buffer.from('installer ')
  const second = Buffer.from('content')
  const installer = Buffer.concat([first, second])
  const checksumName = `SHA256SUMS-${version}.txt`
  const digest = createHash('sha256').update(installer).digest('hex')
  const index = `https://gitee.com/api/v5/repos/qingcode/next/releases?per_page=100`
  const assets = [`${name}.part02`, checksumName, `${name}.part01`]
    .map((name) => ({ name, browser_download_url: base + name }))
  const responses = new Map([
    ['https://api.github.com/repos/Fracizz/QingCode/releases?per_page=100', Buffer.from('[]')],
    [index, Buffer.from(JSON.stringify([{ tag_name: `next-v${version}`, assets }]))],
    [base + checksumName, Buffer.from(`${digest}  ${name}\n`)],
    [base + name + '.part01', first],
    [base + name + '.part02', Buffer.from('invalid')],
  ])
  mocks.request.mockImplementation(({ url }: { url: string }) => {
    const data = responses.get(url)
    const followRedirect = vi.fn()
    const request = Object.assign(new EventEmitter(), {
      setHeader: vi.fn(), abort: vi.fn(), followRedirect,
      end: () => queueMicrotask(() => {
        if (url.startsWith(base)) {
          request.emit('redirect', 302, 'GET', 'https://foruda.gitee.com/attachment/file')
          if (!followRedirect.mock.calls.length) return
        }
        request.emit('response', Object.assign(Readable.from(data ? [data] : []), { statusCode: data ? 200 : 404, headers: {} }))
      }),
    })
    return request
  })
  const mainFrame = {}
  const contents = { mainFrame, send: vi.fn(), isDestroyed: () => false }
  const invoke = (method: string, ...args: unknown[]) => mocks.handle.mock.calls
    .find(([name]) => name === method)![1]({ senderFrame: mainFrame }, ...args)

  try {
    register(() => contents as never, false)
    expect(await invoke('updates:check')).toMatchObject({ version, assets: [{ parts: expect.any(Array) }] })
    await expect(invoke('updates:download', version, 'Gitee')).rejects.toThrow('integrity')
    expect(await invoke('updates:install', version)).toBe(false)

    responses.set(base + name + '.part02', second)
    expect(await invoke('updates:download', version, 'Gitee')).toBe(true)
    expect(await readFile(join(directory, 'app-updates', name))).toEqual(installer)
  } finally {
    vi.unstubAllGlobals()
    Object.defineProperty(process, 'platform', platform)
    await rm(directory, { recursive: true, force: true })
  }
})
