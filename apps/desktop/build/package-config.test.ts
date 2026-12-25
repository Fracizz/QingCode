import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import packageConfig from './package-config.mjs'
import { findRuntimeCandidate, runtimeFile } from '../src/backend/sshRuntimeAssets'
import { pruneReleaseVersions } from './release-retention.mjs'
import { androidVersionCode, releasePackages } from '../../../scripts/qn-release-version.mjs'

// 打包测试不访问网络，使用与模拟 ZIP 一致的归档摘要。生产摘要由独立的运行时测试覆盖。
vi.mock('../src/shared/nodeRuntimes.json', async (importOriginal) => {
  const { default: pins } = await importOriginal<typeof import('../src/shared/nodeRuntimes.json')>()
  const archiveSha256 = createHash('sha256').update('test-zip').digest('hex')
  return { default: { ...pins, 'win-x64': { ...pins['win-x64'], archiveSha256 } } }
})

let root: string
let projectDir: string

function setOrigin(url: string) {
  execFileSync('git', ['config', '--local', 'remote.origin.url', url], { cwd: root })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qingcode-package-'))
  projectDir = join(root, 'apps', 'desktop')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ version: '0.0.1' }))
  execFileSync('git', ['init', '--quiet', root])
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('打包测试禁止联网') }))
  vi.stubEnv('QINGCODE_WINDOWS_NODE_ZIP', undefined)
  vi.stubEnv('QINGCODE_PACKAGE_CHANNEL', undefined)
  vi.stubEnv('QINGCODE_PACKAGE_VARIANT', undefined)
  vi.stubEnv('QINGCODE_PACKAGE_BASE_VERSION', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

test('默认出新的 Beta 并在当前工作树预留各自的产物目录', () => {
  setOrigin('https://github.com/example/QingCode.git')
  const first = packageConfig({ projectDir }, undefined, 1000)
  const second = packageConfig({ projectDir }, undefined, 1000)

  expect(first.extraMetadata.version).toBe('0.0.3-beta.1000')
  expect(second.extraMetadata.version).toBe('0.0.3-beta.1001')
  expect(first.directories.output).toBe(join('..', '..', 'release', '0.0.3-beta.1000'))
  expect(existsSync(join(projectDir, first.directories.output))).toBe(true)
  expect(existsSync(join(root, 'release', '0.0.3-beta.1000'))).toBe(true)
  expect(existsSync(join(projectDir, second.directories.output))).toBe(true)
  expect(first.publish).toEqual({
    provider: 'github',
    owner: 'example',
    repo: 'QingCode',
    tagNamePrefix: 'next-v',
    releaseType: 'prerelease',
  })
  expect(JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')).version).toBe('0.0.1')
})

test('明确选择 stable 时使用正式版本和当前 fork', () => {
  setOrigin('git@github.com:my-fork/QingCode-Next.git')
  vi.stubEnv('QINGCODE_PACKAGE_CHANNEL', 'stable')

  expect(packageConfig({ projectDir })).toEqual({
    extraMetadata: { version: '0.0.3', qnPackageVariant: 'standard' },
    artifactName: 'QingCode-Next-${version}-${arch}.${ext}',
    mac: { artifactName: 'QingCode-Next-${version}-macos-${arch}.${ext}' },
    directories: { output: join('..', '..', 'release', '0.0.3') },
    afterPack: expect.any(Function),
    afterAllArtifactBuild: expect.any(Function),
    publish: {
      provider: 'github',
      owner: 'my-fork',
      repo: 'QingCode-Next',
      tagNamePrefix: 'next-v',
      releaseType: 'release',
    },
  })
})

test('内置 Server 使用安装包的最终发行版本并保留构建哈希', async () => {
  const config = packageConfig({ projectDir }, undefined, 1000)
  const version = '0.0.5-beta.6'
  const appOutDir = join(root, 'win-unpacked')
  const resources = join(appOutDir, 'resources')
  await config.afterPack({
    appOutDir,
    packager: {
      appInfo: { version },
      getResourcesDir: (dir: string) => join(dir, 'resources'),
    },
  })

  expect(existsSync(join(resources, 'node-runtime'))).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  const bundle = join(resources, 'server', 'qn-server.cjs')
  const manifest = JSON.parse(readFileSync(join(resources, 'server', 'qn-server.json'), 'utf8'))
  expect(manifest.version).toBe(version)
  expect(manifest.runtimeVersion).toMatch(/^0\.0\.5-beta\.6\+[a-f0-9]{12}$/)
  expect(manifest.builtAt).toEqual(expect.any(Number))
  expect(manifest.sha256).toBe(createHash('sha256').update(readFileSync(bundle)).digest('hex'))
  const result = JSON.parse(execFileSync(process.execPath, [bundle, 'version'], { encoding: 'utf8' }))
  expect(result.version).toBe(manifest.runtimeVersion)
  // 构建时间回填在哈希之后，Server 自报的值须与清单一致，目标机才能据此判断构建先后。
  expect(result.builtAt).toBe(manifest.builtAt)
})

test('延续源清单中已有的 Beta 版本，并允许无 GitHub origin 的本地构建', () => {
  setOrigin('https://gitee.com/example/qingcode.git')
  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ version: '0.0.3-beta.38' }))

  const config = packageConfig({ projectDir }, undefined, 10)
  expect(config.extraMetadata.version).toBe('0.0.3-beta.39')
  expect(config.publish).toBeNull()
})

test('拒绝未知的渠道值', () => {
  vi.stubEnv('QINGCODE_PACKAGE_CHANNEL', 'release')
  expect(() => packageConfig({ projectDir })).toThrow('只支持 beta 或 stable')
  expect(existsSync(join(root, 'release'))).toBe(false)
})

test('指定本次打包的基础版本时仍默认出 Beta', () => {
  vi.stubEnv('QINGCODE_PACKAGE_BASE_VERSION', '0.0.4')
  expect(packageConfig({ projectDir }, undefined, 1000).extraMetadata.version).toBe('0.0.4-beta.1000')
})

test('Android 测试版与正式版的安装版本号严格递增，首版可覆盖 Rust 0.1.23', () => {
  expect(androidVersionCode('0.0.3-beta.39')).toBe(203039)
  expect(androidVersionCode('0.0.3-beta.39')).toBeGreaterThan(123999)
  expect(androidVersionCode('0.0.3-beta.40')).toBeGreaterThan(androidVersionCode('0.0.3-beta.39'))
  expect(androidVersionCode('0.0.3')).toBeGreaterThan(androidVersionCode('0.0.3-beta.998'))
  expect(androidVersionCode('0.0.4-beta.1')).toBeGreaterThan(androidVersionCode('0.0.3'))
  expect(() => androidVersionCode('0.0.3-beta.999')).toThrow('超出范围')
  expect(() => androidVersionCode('0.0.2')).toThrow('超出范围')
})

test('成功出包后按产物时间保留最近两个已生成版本', () => {
  const release = join(root, 'release')
  const putArtifact = (version: string, time: number, suffix: string) => {
    const folder = join(release, version)
    mkdirSync(folder, { recursive: true })
    const file = join(folder, `QingCode-Next-${version}-${suffix}`)
    writeFileSync(file, 'package')
    utimesSync(file, time, time)
    return file
  }
  putArtifact('0.0.3', 1000, 'Android.apk')
  putArtifact('0.0.2-beta.4', 2000, 'x64.exe')
  mkdirSync(join(release, '0.0.4-beta.1'))
  mkdirSync(join(release, 'notes'))
  const config = packageConfig({ projectDir }, undefined, 3000)
  const version = config.extraMetadata.version
  const file = putArtifact(version, 3000, 'x64.exe')
  const outDir = join(release, version)

  config.afterAllArtifactBuild({ outDir, artifactPaths: [] })
  expect(existsSync(join(release, '0.0.3'))).toBe(true)

  config.afterAllArtifactBuild({ outDir, artifactPaths: [file] })
  expect(existsSync(join(release, '0.0.3'))).toBe(false)
  expect(existsSync(join(release, '0.0.2-beta.4'))).toBe(true)
  expect(existsSync(file)).toBe(true)
  expect(existsSync(join(release, '0.0.4-beta.1'))).toBe(true)
  expect(existsSync(join(release, 'notes'))).toBe(true)
})

test('同层产物和旧目录按版本一起计算，整组清理旧版', () => {
  const release = join(root, 'release')
  mkdirSync(release)
  const put = (directory: string, name: string, time: number) => {
    const file = join(directory, name)
    writeFileSync(file, 'package')
    utimesSync(file, time, time)
    return file
  }
  const oldestExe = put(release, 'QingCode-Next-0.0.3-beta.1-x64.exe', 1000)
  const oldestApk = put(release, 'QingCode-Next-0.0.3-beta.1-android.apk', 1000)
  const oldestChecksum = put(release, 'SHA256SUMS-0.0.3-beta.1.txt', 1000)
  const remainingDir = join(release, '0.0.3-beta.2')
  mkdirSync(remainingDir)
  const oldLayoutExe = put(remainingDir, 'QingCode-Next-0.0.3-beta.2-x64.exe', 2000)
  const flatExe = put(release, 'QingCode-Next-0.0.3-beta.3-x64.exe', 3000)
  const flatApk = put(release, 'QingCode-Next-0.0.3-beta.3-android.apk', 3000)
  const flatChecksum = put(release, 'SHA256SUMS-0.0.3-beta.3.txt', 3000)
  const duplicateDir = join(release, '0.0.3-beta.3')
  mkdirSync(duplicateDir)
  const duplicate = put(duplicateDir, 'QingCode-Next-0.0.3-beta.3-x64.exe', 3000)
  const pending = put(release, 'QingCode-Next-0.0.3-beta.4-x64.exe', 4000)
  const notes = put(release, 'notes.txt', 4000)

  expect(pruneReleaseVersions(release)).toEqual(['0.0.3-beta.1'])
  for (const file of [oldestExe, oldestApk, oldestChecksum]) expect(existsSync(file)).toBe(false)
  for (const file of [oldLayoutExe, flatExe, flatApk, flatChecksum, duplicate, pending, notes]) {
    expect(existsSync(file)).toBe(true)
  }
})

test('清理本机旧版本时一并移除 Hub 部署包', () => {
  const release = join(root, 'release')
  mkdirSync(release)
  const suffixes = ['x64.exe', 'x64-offline.exe', 'android.apk', 'hub-linux-x64.tar.gz', 'hub-linux-arm64.tar.gz']
  const files = (version: string) => [...suffixes.map((suffix) => `QingCode-Next-${version}-${suffix}`), `SHA256SUMS-${version}.txt`]
    .map((name) => join(release, name))
  for (const beta of [1, 2, 3]) {
    for (const file of files(`0.0.7-beta.${beta}`)) {
      writeFileSync(file, 'package')
      utimesSync(file, beta * 1000, beta * 1000)
    }
  }

  expect(pruneReleaseVersions(release)).toEqual(['0.0.7-beta.1'])
  expect(files('0.0.7-beta.1').some((file) => existsSync(file))).toBe(false)
  expect(files('0.0.7-beta.2').every((file) => existsSync(file))).toBe(true)
})

test('只有离线版携带压缩运行时，标准版下载同一版本且共享远端缓存', async () => {
  const target = { os: 'Linux', arch: 'x86_64', home: '/home/test', nodePath: '', nodeVersion: '', sha256sumPath: 'sha256sum' }
  const online = await findRuntimeCandidate(join(root, 'standard'), target)
  vi.stubEnv('QINGCODE_PACKAGE_VARIANT', 'offline')
  const config = packageConfig({ projectDir }, 'stable')
  expect(config.extraMetadata.qnPackageVariant).toBe('offline')
  expect(config.artifactName).toBe('QingCode-Next-${version}-${arch}-offline.${ext}')
  expect(config.mac.artifactName).toBe('QingCode-Next-${version}-macos-${arch}-offline.${ext}')
  const zip = join(root, 'test.zip')
  writeFileSync(zip, 'test-zip')
  vi.stubEnv('QINGCODE_WINDOWS_NODE_ZIP', zip)
  const resources = join(root, 'offline')
  await config.afterPack({ appOutDir: root, packager: { getResourcesDir: () => resources, appInfo: { version: '0.0.5' } } })
  const offline = await findRuntimeCandidate(resources, target)
  expect(offline).toMatchObject({ version: online?.version, sha256: online?.sha256 })
  expect(offline?.url).toBeUndefined()
  expect(offline?.file).toMatch(/linux-x64\.gz$/)
  expect(existsSync(join(resources, 'node-runtime', 'LICENSE'))).toBe(true)
  expect(online?.url).toContain(`node-${offline?.version}-linux-x64.tar.gz`)

  const win = { ...target, os: 'Windows', arch: 'AMD64', home: 'C:/Users/test' }
  const bundled = (await findRuntimeCandidate(resources, win))!
  const standard = (await findRuntimeCandidate(join(root, 'standard'), win))!
  expect(bundled).toMatchObject({ version: 'v24.22.3', sha256: standard.sha256, archiveSha256: standard.archiveSha256 })
  expect(bundled.file).toBe(join(resources, 'node-runtime', standard.file))
  expect(bundled.url).toBeUndefined()
  expect(await runtimeFile(bundled, root, vi.fn())).toBe(bundled.file)
  expect((await findRuntimeCandidate(resources, { ...win, arch: 'ARM64' }))?.url).toContain('win-arm64.zip')
  expect(fetch).not.toHaveBeenCalled()
}, 20000)

test('集成版拒绝下载内容与固定摘要不符的 Windows 包，不生成完整清单', async () => {
  const { prepareNodeRuntime } = await import('./prepare-node-runtime.mjs')
  const resources = join(root, 'bad-zip')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('corrupt')))
  await expect(prepareNodeRuntime(resources)).rejects.toThrow('Windows x64 Node ZIP 校验失败')
  expect(fetch).toHaveBeenCalledWith('https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip', expect.anything())
  expect(existsSync(join(resources, 'manifest.json'))).toBe(false)
  expect(existsSync(join(resources, 'node-v24.22.3-win-x64.zip'))).toBe(false)
}, 20000)

test('拒绝无效的打包类型', () => {
  vi.stubEnv('QINGCODE_PACKAGE_VARIANT', 'typo')
  expect(() => packageConfig({ projectDir })).toThrow('只支持 standard 或 offline')
})

test('云端 Beta 只构建标准版，正式版为四种桌面目标单独构建集成版', () => {
  const beta = releasePackages('0.0.8-beta.1')
  const stable = releasePackages('0.0.8')
  expect(beta.map(({ suffix }) => suffix)).toEqual([
    'x64.exe', 'linux-x64.tar.gz', 'macos-arm64.dmg', 'macos-x64.dmg', 'android.apk',
  ])
  expect(stable.filter(({ variant }) => variant === 'standard')).toEqual(beta)
  expect(stable.filter(({ variant }) => variant === 'offline').map(({ suffix }) => suffix)).toEqual([
    'x64-offline.exe', 'linux-x64-offline.tar.gz', 'macos-arm64-offline.dmg', 'macos-x64-offline.dmg',
  ])
})
