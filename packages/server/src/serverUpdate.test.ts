import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ensureRunDir, resolvePaths } from './paths'
import { ServerUpdater, verifyServerRelease } from './serverUpdate'
import { readGoodServer, saveGoodServer, writeUpgradeFailure } from './serverFallback'

const keys = generateKeyPairSync('ed25519')
const trusted = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const bytes = Buffer.from('test server')
const hash = createHash('sha256').update(bytes).digest('hex')
const archive = brotliCompressSync(bytes)
const packed = archive.toString('base64')
const version = '1.1.0'
const release = (v = version, builtAt = 2, minNode = 18) => {
  const payload = JSON.stringify({
    format: 'qn-server-v1', updateKey: trusted, version: v, runtimeVersion: v + '+123456789abc',
    builtAt, size: bytes.length, sha256: hash, minNode,
  })
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString('base64') })
}

let root: string
let updater: ServerUpdater
let enabled = true
const download = vi.fn<(url: string) => Promise<Response>>()
const file = () => join(root, 'bin', version + '-' + hash.slice(0, 12), 'qn-server.cjs')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-offer-'))
  enabled = true
  const paths = resolvePaths(root)
  ensureRunDir(paths)
  vi.stubGlobal('fetch', download.mockReset().mockRejectedValue(new Error('offline')))
  updater = new ServerUpdater({
    trusted, paths, script: join(root, 'app', 'qn-server.cjs'), current: { version: '1.0.0+123456789abc', builtAt: 1 },
    busy: () => true, enabled: () => enabled, warn: vi.fn(),
  })
})

afterEach(async () => {
  updater.stop()
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

it('无桌面端时只下载 GitHub 正式版，校验签名及解压内容，忙时保留候选', async () => {
  download.mockResolvedValueOnce(new Response(release())).mockResolvedValueOnce(new Response(new Uint8Array(archive)))
  updater.tick(Date.now() + 61_000)
  await vi.waitFor(async () => expect(await readFile(file())).toEqual(bytes))
  updater.tick(Date.now() + 62_000)
  expect(download.mock.calls.map(([url]) => url)).toEqual([
    'https://github.com/Fracizz/QingCode/releases/latest/download/qn-server-update.json',
    'https://github.com/Fracizz/QingCode/releases/download/next-v1.1.0/qn-server.cjs.br',
  ])
  expect(await updater.offer(release())).toEqual({ status: 'queued' })
})

it('直链失败后只接受匹配签名的中转内容，已有候选不会被低版本覆盖', async () => {
  expect(await updater.offer(release())).toEqual({ status: 'relay' })
  await expect(updater.offer(release(), brotliCompressSync(Buffer.from('bad')).toString('base64'))).rejects.toThrow()
  await expect(stat(file())).rejects.toThrow()
  expect(await updater.offer(release(), packed)).toEqual({ status: 'queued' })
  expect(await updater.offer(release('1.0.1'))).toEqual({ status: 'queued' })
  expect(download).toHaveBeenCalledOnce()
})

it('拒绝陌生签名、改包、倒退、测试版、运行时不兼容和冷却期版本，不触发联网', async () => {
  expect(() => verifyServerRelease(release(), '')).toThrow()
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  expect(() => verifyServerRelease(release(), other)).toThrow()
  await expect(updater.offer(release().replace('1.1.0', '9.0.0'))).rejects.toThrow()
  expect(await updater.offer(release('0.9.0'))).toEqual({ status: 'current' })
  expect(await updater.offer(release('1.2.0-beta.1'))).toEqual({ status: 'incompatible' })
  expect(await updater.offer(release(version, 2, 99))).toEqual({ status: 'incompatible' })
  writeUpgradeFailure(resolvePaths(root).runDir, { version: version + '+123456789abc', at: Date.now(), reason: 'test' })
  expect(await updater.offer(release())).toEqual({ status: 'cooldown' })
  enabled = false
  updater.tick(Date.now() + 61_000)
  expect(await updater.offer(release())).toEqual({ status: 'disabled' })
  expect(download).not.toHaveBeenCalled()
})

it('并发请求只准备一份，重定向不会把下载带到其他主机', async () => {
  download.mockResolvedValueOnce(Response.redirect('https://example.invalid/unknown'))
  const first = updater.offer(release())
  expect(await updater.offer(release())).toEqual({ status: 'busy' })
  expect(await first).toEqual({ status: 'relay' })
  expect(download).toHaveBeenCalledOnce()
})

it('随应用安装的 ConPTY 跟着新版本目录和回退副本走，更新后终端不会变慢', async () => {
  const app = join(root, 'app')
  await mkdir(join(app, 'conpty', 'lib'), { recursive: true })
  await writeFile(join(app, 'conpty', 'lib', 'index.js'), 'addon')
  await writeFile(join(app, 'qn-server.cjs'), 'current')
  expect(await updater.offer(release(), packed)).toEqual({ status: 'queued' })
  expect(await readFile(join(dirname(file()), 'conpty', 'lib', 'index.js'), 'utf8')).toBe('addon')
  expect((await readdir(dirname(file()))).sort()).toEqual(['conpty', 'qn-server.cjs'])

  const { runDir } = resolvePaths(root)
  saveGoodServer(runDir, { version: '1.0.0', script: join(app, 'qn-server.cjs'), program: process.execPath })
  const good = readGoodServer(runDir)!.script
  expect(await readFile(join(dirname(good), 'conpty', 'lib', 'index.js'), 'utf8')).toBe('addon')
})

it('脚本已下载但缺少 ConPTY 时补上，远端部署没有该目录时照常更新', async () => {
  expect(await updater.offer(release(), packed)).toEqual({ status: 'queued' })
  expect(await readdir(dirname(file()))).toEqual(['qn-server.cjs'])
  updater.stop()
  await mkdir(join(root, 'app', 'conpty'), { recursive: true })
  await writeFile(join(root, 'app', 'conpty', 'package.json'), '{}')
  updater = new ServerUpdater({
    trusted, paths: resolvePaths(root), script: join(root, 'app', 'qn-server.cjs'), current: { version: '1.0.0+123456789abc', builtAt: 1 },
    busy: () => true, enabled: () => true, warn: vi.fn(),
  })
  expect(await updater.offer(release())).toEqual({ status: 'queued' })
  expect((await readdir(dirname(file()))).sort()).toEqual(['conpty', 'qn-server.cjs'])
})
