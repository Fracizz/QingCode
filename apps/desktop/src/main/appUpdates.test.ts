import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  app: { getPath: mocks.getPath, getAppPath: mocks.getPath, getVersion: () => '0.0.3', isPackaged: true, quit: mocks.quit },
  ipcMain: { handle: mocks.handle },
  net: { request: mocks.request },
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))

it.each(['standard', 'offline'])('%s 启动检查只读取对应安装类型，验证下载后才允许覆盖安装并重启', async (variant) => {
  vi.clearAllMocks()
  const directory = await mkdtemp(join(tmpdir(), 'qn-update-test-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  mocks.getPath.mockReturnValue(directory)
  await writeFile(join(directory, 'package.json'), JSON.stringify({ qnPackageVariant: variant }))
  const version = '0.0.4'
  const name = `QingCode-Next-${version}-x64${variant === 'offline' ? '-offline' : ''}.exe`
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
  let launchFails = true
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    queueMicrotask(() => launchFails ? child.emit('error', new Error('spawn failed')) : child.emit('spawn'))
    return child
  })
  const mainFrame = {}
  const contents = { mainFrame, send: vi.fn(), isDestroyed: () => false }
  const invoke = (method: string, ...args: unknown[]) => mocks.handle.mock.calls
    .find(([name]) => name === method)![1]({ senderFrame: mainFrame }, ...args)

  try {
    const updateInUse = registerAppUpdates(() => contents as never, false)
    expect(mocks.request).not.toHaveBeenCalled()
    expect(invoke('updates:beta-default')).toBe(variant === 'offline' ? null : false)
    const first = invoke('updates:check')
    const concurrent = invoke('updates:check')
    expect(await first).toMatchObject({ version })
    expect(await concurrent).toMatchObject({ version })
    expect(mocks.request.mock.calls.map(([request]) => request.url)).toEqual([
      'https://api.github.com/repos/Fracizz/QingCode/releases?per_page=100',
      ...(variant === 'offline' ? [] : ['https://gitee.com/api/v5/repos/FrancizTest_admin/qing-code/releases?per_page=100']),
    ])
    expect(await invoke('updates:check')).toMatchObject({ version })
    expect(mocks.request).toHaveBeenCalledTimes(variant === 'offline' ? 2 : 4)
    if (variant === 'standard') {
      const previous = invoke('updates:check', false)
      const switched = invoke('updates:check', true)
      expect(await previous).toBeNull()
      expect(await switched).toMatchObject({ version })
    }
    expect(await invoke('updates:install', version)).toBe('unavailable')
    await expect(invoke('updates:download', version, 'GitHub')).rejects.toThrow('integrity')
    expect(mocks.spawn).not.toHaveBeenCalled()

    const abort = vi.fn()
    mocks.request.mockImplementationOnce(() => Object.assign(new EventEmitter(), {
      setHeader: vi.fn(), abort, end: vi.fn(),
    }))
    const pending = invoke('updates:download', version, 'GitHub')
    await vi.waitFor(() => expect(mocks.request.mock.results.at(-1)?.value.abort).toBe(abort))
    await invoke('updates:cancel')
    expect(await pending).toBe('cancelled')
    expect(abort).toHaveBeenCalled()
    await expect(readFile(join(directory, 'app-updates', name))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await invoke('updates:install', version)).toBe('unavailable')

    packageBytes = payload
    expect(await invoke('updates:download', version, 'GitHub')).toBe(true)
    const file = join(directory, 'app-updates', name)
    expect(updateInUse(file)).toBe(true)
    expect(await readFile(file)).toEqual(payload)
    expect(contents.send).toHaveBeenCalledWith('updates:progress', { stage: 'downloading', received: payload.length, total: payload.length })
    expect(contents.send).toHaveBeenLastCalledWith('updates:progress', { stage: 'verifying' })

    await writeFile(file, 'modified after download')
    expect(await invoke('updates:install', version)).toBe('invalid')
    expect(updateInUse(file)).toBe(false)
    expect(mocks.spawn).not.toHaveBeenCalled()
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })

    expect(await invoke('updates:download', version, 'GitHub')).toBe(true)
    expect(await invoke('updates:install', version)).toBe('launch-failed')
    expect(mocks.quit).not.toHaveBeenCalled()
    expect(await readFile(file)).toEqual(payload)

    launchFails = false
    contents.send.mockClear()
    expect(await invoke('updates:install', version)).toBe('started')
    expect(contents.send.mock.calls).toEqual([
      ['updates:install-stage', 'verifying'],
      ['updates:install-stage', 'starting'],
    ])
    expect(mocks.spawn).toHaveBeenLastCalledWith(file, ['/S', '--updated', '--force-run', '--qn-update-window'],
      expect.objectContaining({ detached: true }))
    await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledOnce())
  } finally {
    Object.defineProperty(process, 'platform', platform)
    await rm(directory, { recursive: true, force: true })
  }
})

it('标准版按顺序合并 Gitee 安装包分片，校验不通过时无法安装', async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('__QN_GITEE_RELEASE_REPOSITORY__', 'qingcode/next')
  const { registerAppUpdates: register } = await import('./appUpdates')
  const directory = await mkdtemp(join(tmpdir(), 'qn-split-update-test-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  mocks.getPath.mockReturnValue(directory)
  await writeFile(join(directory, 'package.json'), JSON.stringify({ qnPackageVariant: 'standard' }))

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
    expect(await invoke('updates:install', version)).toBe('unavailable')

    responses.set(base + name + '.part02', second)
    expect(await invoke('updates:download', version, 'Gitee')).toBe(true)
    expect(await readFile(join(directory, 'app-updates', name))).toEqual(installer)
    const identityUrls = mocks.request.mock.calls.flatMap(([{ url }], call) =>
      mocks.request.mock.results[call]!.value.setHeader.mock.calls.some(([key]: [string]) => key === 'Accept-Encoding') ? [url] : [])
    expect(identityUrls).not.toContain(index)
    expect(identityUrls).toContain(`${base}${name}.part01`)
  } finally {
    vi.unstubAllGlobals()
    Object.defineProperty(process, 'platform', platform)
    await rm(directory, { recursive: true, force: true })
  }
})
