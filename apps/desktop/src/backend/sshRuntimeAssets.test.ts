import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { parseProbe, parseRemoteSha, parseRuntimeManifest } from './remoteCommands'
import { findRuntimeCandidate, runtimeFile, runtimePlatform } from './sshRuntimeAssets'
import { runtimeCommands, runtimeFailure } from './sshRuntimeCommands'

const linux = { os: 'Linux', arch: 'x86_64', home: '/home/u', nodePath: '', nodeVersion: '', sha256sumPath: 'sha256sum' }
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sample = { version: 'v24.0.0', file: 'node-test.tar.gz', url: 'https://host.invalid/node', sha256: digest('node'), archiveSha256: digest('archive') }
const exec = promisify(execFile)
let root: string | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

it.each([
  ['Linux', 'aarch64', 'linux-arm64.tar.gz'],
  ['Linux', 'x86_64', 'linux-x64.tar.gz'],
  ['Darwin', 'arm64', 'darwin-arm64.tar.gz'],
  ['Darwin', 'x86_64', 'darwin-x64.tar.gz'],
  ['Windows', 'AMD64', 'win-x64.zip'],
  ['Windows', 'ARM64', 'win-arm64.zip'],
])('%s %s 按目标架构选固定的官方包', async (os, arch, suffix) => {
  root = await mkdtemp(join(tmpdir(), 'qn-platform-'))
  const asset = await findRuntimeCandidate(root, { ...linux, os, arch })
  const version = suffix === 'linux-x64.tar.gz' ? 'v26.13.0' : 'v24.22.3'
  expect(asset?.url).toBe(`https://nodejs.org/dist/${version}/node-${version}-${suffix}`)
  expect(asset?.sha256).toMatch(/^[a-f0-9]{64}$/)
  expect(asset?.archiveSha256).toMatch(/^[a-f0-9]{64}$/)
})

it('musl 不误用 glibc，未知架构不猜测安装包，压缩包必须有独立校验值', async () => {
  const probe = parseProbe('QN_OS=Linux\nQN_ARCH=x86_64\nQN_HOME=/root\nQN_SHA256SUM=sha256sum\nQN_LIBC=musl')
  expect(runtimePlatform(probe)).toBe('linux-x64-musl')
  expect(await findRuntimeCandidate('', { ...probe, arch: 'aarch64' })).toBeNull()
  expect(runtimePlatform({ ...linux, arch: 'riscv64' })).toBeNull()
  expect(() => parseRuntimeManifest({ version: 'v26', targets: { x: { file: 'node.gz', sha256: sample.sha256 } } })).toThrow()
})

it('按需下载、复用离线缓存，缓存损坏时重新校验且不发布错误内容', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-download-'))
  const fetch = vi.fn(async () => new Response('archive'))
  vi.stubGlobal('fetch', fetch)
  const file = await runtimeFile(sample, root, vi.fn())
  expect(file).toBe(join(root, 'runtime-downloads', sample.file))
  expect(await runtimeFile(sample, root, vi.fn())).toBe(file)
  expect(fetch).toHaveBeenCalledOnce()
  await writeFile(file, 'corrupt')
  fetch.mockResolvedValueOnce(new Response('bad'))
  await expect(runtimeFile(sample, root, vi.fn())).rejects.toThrow('校验失败。可将离线包')
  expect(await readdir(join(root, 'runtime-downloads'))).toEqual([sample.file])
  await runtimeFile(sample, root, vi.fn())
  expect(await readFile(file, 'utf8')).toBe('archive')
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('只读复用预置离线包，不把它移入可清理缓存', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-offline-runtime-'))
  const offline = join(root, 'node-runtime', sample.file)
  await mkdir(join(root, 'node-runtime'))
  await writeFile(offline, 'archive')
  expect(await runtimeFile(sample, root, vi.fn())).toBe(offline)
  expect(await readdir(root)).toEqual(['node-runtime'])
})

it('取消下载后不会留下临时文件或发布未校验的缓存', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-download-cancel-'))
  const controller = new AbortController()
  vi.stubGlobal('fetch', async () => {
    controller.abort()
    return new Response('archive')
  })
  await expect(runtimeFile(sample, root, vi.fn(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readdir(join(root, 'runtime-downloads'))).toEqual([])
})

it('Windows 引导不依赖系统 Node，提取单个 exe，文件就位前校验和试运行', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-win-'))
  const probe = { ...linux, home: "C:/Users/O'Brien", os: 'Windows', arch: 'AMD64' }
  const asset = (await findRuntimeCandidate(root, probe))!
  const plan = runtimeCommands(probe, asset, 'test')
  const decode = (cmd: string) => Buffer.from(cmd.split(' ').at(-1)!, 'base64').toString('utf16le')
  expect(plan.upload).toMatch(/^\/C:\/Users\/O'Brien\/.+\.archive$/)
  expect(plan.path).toContain(`node-${asset.sha256.slice(0, 16)}/bin/node.exe`)
  expect(decode(plan.probe)).toContain("O''Brien")
  expect(decode(plan.unpack)).toContain("GetEntry('node-v24.22.3-win-x64/node.exe')")
  expect(decode(plan.verify)).toContain('.node-test.exe')
  expect(decode(plan.test)).toContain(".node-test.exe' -e 0")
  expect(decode(plan.commit)).toContain(asset.sha256)
  for (const command of [plan.preflight, plan.probe, plan.unpack, plan.test, plan.commit]) {
    expect(decode(command)).not.toMatch(/\$env:|setx|winget|npm/i)
  }
})

it.skipIf(process.platform !== 'linux')('POSIX tar 解包只取 node，路径含单引号时完成暂存、验证和清理', async () => {
  root = await mkdtemp(join(tmpdir(), "qn-archive-'"))
  const script = '#!/bin/sh\nexit 0\n'
  await mkdir(join(root, 'node-test/bin'), { recursive: true })
  await writeFile(join(root, 'node-test/bin/node'), script)
  await writeFile(join(root, 'node-test/bin/npm'), 'npm')
  const plan = runtimeCommands({ ...linux, home: root }, { ...sample, sha256: digest(script) }, 'id')
  const run = async (cmd: string) => (await exec('/bin/sh', ['-c', cmd])).stdout
  await run(plan.probe)
  await exec('tar', ['-czf', plan.upload, 'node-test'], { cwd: root })
  await run(plan.unpack)
  expect(parseRemoteSha(await run(plan.verify))).toBe(digest(script))
  expect(await run(plan.test)).toContain('QN_NODE_OK')
  await run(plan.commit)
  await run(plan.cleanup)
  expect(await readdir(join(plan.path, '..'))).toEqual(['node'])
  expect(await run(plan.check)).toContain('QN_NODE_OK')
})

it('区分共享库、版本和执行权限问题', () => {
  expect(runtimeFailure('error while loading shared libraries: libatomic.so.1: cannot open shared object file')).toContain('libatomic.so.1')
  expect(runtimeFailure('GLIBC_2.28 not found')).toContain('版本过低')
  expect(runtimeFailure('Permission denied')).toContain('noexec')
})

it('Windows x64 先取 GitHub 按 Node 版本归档的 ZIP，校验后直接复用电脑缓存', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-win-cache-'))
  const asset = (await findRuntimeCandidate(root, { ...linux, os: 'Windows', arch: 'AMD64' }))!
  expect(asset.mirrorUrl).toBe('https://github.com/Fracizz/QingCode/releases/download/node-runtime-v24.22.3/node-v24.22.3-win-x64.zip')
  expect(asset.archiveSha256).toBe('e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f')
  const redirected = 'https://release-assets.githubusercontent.com/asset'
  const fetch = vi.fn(async (url: string) => url === asset.mirrorUrl ? Response.redirect(redirected) : new Response('archive'))
  vi.stubGlobal('fetch', fetch)
  const fixture = { ...asset, archiveSha256: sample.archiveSha256 }
  const file = await runtimeFile(fixture, root, vi.fn())
  expect(await runtimeFile(fixture, root, vi.fn())).toBe(file)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([asset.mirrorUrl, redirected])
})

it.each(['missing', 'corrupt', 'redirect'])('归档不可用时回退官网，始终校验同一摘要（%s）', async (failure) => {
  root = await mkdtemp(join(tmpdir(), 'qn-fallback-'))
  const mirrorUrl = 'https://github.com/Fracizz/QingCode/releases/download/node-runtime-v24.0.0/node-test.tar.gz'
  const fetch = vi.fn(async (url: string) => {
    if (url === sample.url) return new Response('archive')
    if (failure === 'missing') return new Response(null, { status: 404 })
    if (failure === 'redirect') return Response.redirect('https://not-github.invalid/package')
    return new Response('corrupt-archive')
  })
  vi.stubGlobal('fetch', fetch)
  const file = await runtimeFile({ ...sample, mirrorUrl }, root, vi.fn())
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([mirrorUrl, sample.url])
  expect(await readFile(file, 'utf8')).toBe('archive')
})

it('取消归档下载时不会继续请求官网', async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-mirror-abort-'))
  const controller = new AbortController()
  const fetch = vi.fn(async () => {
    controller.abort()
    throw controller.signal.reason
  })
  vi.stubGlobal('fetch', fetch)
  const asset = { ...sample, mirrorUrl: 'https://github.com/Fracizz/QingCode/releases/download/node-runtime-v24.0.0/node-test.tar.gz' }
  await expect(runtimeFile(asset, root, vi.fn(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledOnce()
  expect(await readdir(join(root, 'runtime-downloads'))).toEqual([])
})
