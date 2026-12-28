import { expect, it, vi } from 'vitest'
import { compareUpdateVersions, findAppUpdate, orderUpdateSources, parseUpdateNotes, updateChecksum } from './appUpdates'

const repo = 'Fracizz/QingCode'
const github = `https://api.github.com/repos/${repo}/releases?per_page=100`
const gitee = 'https://gitee.com/api/v5/repos/qingcode/next/releases'
const hash = 'ab'.repeat(32)
const platformAsset = (version: string, platform: 'x64.exe' | 'x64-offline.exe' | 'android.apk') => ({
  name: `QingCode-Next-${version}-${platform}`,
  browser_download_url: `https://github.com/${repo}/releases/download/next-v${version}/QingCode-Next-${version}-${platform}`,
  digest: `sha256:${hash}`,
  size: 120,
})
const release = (version: string, ...assets: object[]) => ({ tag_name: `next-v${version}`, assets })

it('按数字比较 Beta 序号，同一版本的正式版高于 Beta', () => {
  expect(compareUpdateVersions('0.0.3-beta.10', '0.0.3-beta.9')).toBe(1)
  expect(compareUpdateVersions('0.0.3', '0.0.3-beta.1740000000000')).toBe(1)
  expect(compareUpdateVersions('0.0.4-beta.1', '0.0.3')).toBe(1)
  expect(compareUpdateVersions('0.0.3', '0.0.3')).toBe(0)
})

it('只提供当前渠道中具有有效平台安装包的 Next 新版本', async () => {
  const stable = platformAsset('0.0.4', 'x64.exe')
  const read = vi.fn(async () => [
    { tag_name: 'v9.0.0', assets: [] },
    { ...release('0.0.7', platformAsset('0.0.7', 'x64.exe')), draft: true },
    release('0.0.6-beta.10', platformAsset('0.0.6-beta.10', 'x64.exe')),
    release('0.0.5', { ...platformAsset('0.0.5', 'x64.exe'), browser_download_url: 'https://evil.example/setup.exe' }),
    release('0.0.4', stable),
    release('0.0.3', platformAsset('0.0.3', 'android.apk')),
  ])

  expect(await findAppUpdate('0.0.3', 'windows', read)).toMatchObject({ version: '0.0.4', assets: [
    { source: 'GitHub', size: 120, sha256: hash },
  ] })
  expect(await findAppUpdate('0.0.3-beta.9', 'windows', read)).toMatchObject({ version: '0.0.6-beta.10' })
  expect(await findAppUpdate('0.0.3', 'windows', read, '', true)).toMatchObject({ version: '0.0.6-beta.10' })
  expect(await findAppUpdate('0.0.3-beta.9', 'windows', read, '', false)).toMatchObject({ version: '0.0.4' })
  expect(await findAppUpdate('0.0.5-beta.1', 'windows', read, '', false)).toBeNull()
  expect(await findAppUpdate('0.0.3-beta.9', 'android', read)).toMatchObject({ version: '0.0.3' })
  expect(await findAppUpdate('0.0.3', 'android', read)).toBeNull()
  expect(read).toHaveBeenCalledWith(github)
})

it('合并两个发布源的同版安装包与双语说明，并在单个源失败时继续', async () => {
  const version = '0.0.4'
  const apk = platformAsset(version, 'android.apk')
  const read = vi.fn(async (url: string) => {
    if (url === github) return [{ ...release(version, apk), body: '## English\nRelease notes' }]
    if (url === `${gitee}?per_page=100`) return [{ ...release(version), id: 42, body: '## 中文\n更新说明' }]
    if (url === `${gitee}/42/attach_files?per_page=100`) return [
      { name: apk.name, browser_download_url: `https://gitee.com/qingcode/next/releases/download/next-v${version}/${apk.name}` },
    ]
    throw new Error('unexpected URL')
  })
  expect(await findAppUpdate('0.0.3', 'android', read, 'qingcode/next')).toMatchObject({
    version, notes: { en: 'Release notes', zh: '更新说明' }, assets: [{ source: 'GitHub' }, { source: 'Gitee' }],
  })
  const fallback = await findAppUpdate('0.0.3', 'android', async (url) => {
    if (url === github) throw new Error('network')
    return read(url)
  }, 'qingcode/next')
  expect(fallback?.assets.map(({ source }) => source)).toEqual(['Gitee'])
})

it('Windows 要求摘要或同版校验清单，清单按准确的安装包文件名取值', async () => {
  const version = '0.0.4'
  const exe = { ...platformAsset(version, 'x64.exe'), digest: undefined }
  const checksum = {
    name: `SHA256SUMS-${version}.txt`,
    browser_download_url: `https://github.com/${repo}/releases/download/next-v${version}/SHA256SUMS-${version}.txt`,
  }
  expect(await findAppUpdate('0.0.3', 'windows', async () => [release(version, exe)])).toBeNull()
  expect(await findAppUpdate('0.0.3', 'windows', async () => [release(version, exe, checksum)])).toMatchObject({
    version, assets: [{ checksumUrl: checksum.browser_download_url }],
  })
  expect(updateChecksum(`${hash.toUpperCase()} *${exe.name}\r\n`, exe.name)).toBe(hash)
  expect(updateChecksum(`${hash}  ${exe.name}\n${'cd'.repeat(32)}  ${exe.name}`, exe.name)).toBeUndefined()
})

it('从 Gitee 读取连续的 Windows 分片，并按界面语言排序下载来源', async () => {
  const version = '0.0.4'
  const name = `QingCode-Next-${version}-x64.exe`
  const part = (file: string, size: number) => ({ name: file, size,
    browser_download_url: `https://gitee.com/qingcode/next/releases/download/next-v${version}/${file}` })
  const manifest = part(`SHA256SUMS-${version}.txt`, 100)
  const first = part(`${name}.part01`, 140)
  const second = part(`${name}.part02`, 120)
  let files = [manifest, second, first]
  const read = vi.fn(async (url: string) => url === github ? [release(version, platformAsset(version, 'x64.exe'))]
    : url === `${gitee}?per_page=100` ? [{ ...release(version), id: 42 }] : files)
  const update = await findAppUpdate('0.0.3', 'windows', read, 'qingcode/next')
  expect(update?.assets[1]).toMatchObject({ name, size: 260, checksumUrl: manifest.browser_download_url, parts: [
    { url: first.browser_download_url, size: 140 }, { url: second.browser_download_url, size: 120 },
  ] })
  expect(orderUpdateSources(update!.assets, 'zh').map(({ source }) => source)).toEqual(['Gitee', 'GitHub'])
  expect(orderUpdateSources(update!.assets, 'en').map(({ source }) => source)).toEqual(['GitHub', 'Gitee'])

  files = [manifest, first, part(`${name}.part03`, 130)]
  expect((await findAppUpdate('0.0.3', 'windows', read, 'qingcode/next'))?.assets).toHaveLength(1)
  files = [first, second]
  expect((await findAppUpdate('0.0.3', 'windows', read, 'qingcode/next'))?.assets).toHaveLength(1)

  const inline = vi.fn(async (url: string) => url === github ? [] : [{ ...release(version, manifest, first, second), id: 42 }])
  expect((await findAppUpdate('0.0.3', 'windows', inline, 'qingcode/next'))?.assets[0]?.parts).toHaveLength(2)
  expect(inline).toHaveBeenCalledTimes(2)
})

it('升级说明支持双语标题以及只有一种语言的现有发行版', () => {
  expect(parseUpdateNotes('## English\r\nChanges\r\n## 简体中文\r\n更新\r\n')).toEqual({ en: 'Changes', zh: '更新' })
  expect(parseUpdateNotes('更新内容')).toEqual({ zh: '更新内容' })
  expect(parseUpdateNotes('Changes')).toEqual({ en: 'Changes' })
})

it('同版本精确选择 Windows 安装类型，缺少对应安装包时不切换类型', async () => {
  const version = '0.0.5'
  const standard = platformAsset(version, 'x64.exe')
  const offline = platformAsset(version, 'x64-offline.exe')
  const read = async () => [release(version, offline, standard)]
  expect((await findAppUpdate('0.0.4', 'windows', read, ''))?.assets[0]?.name).toBe(standard.name)
  expect((await findAppUpdate('0.0.4', 'windows-offline', read, ''))?.assets[0]?.name).toBe(offline.name)
  expect(await findAppUpdate('0.0.4', 'windows-offline', async () => [release(version, standard)], '')).toBeNull()
  expect(await findAppUpdate('0.0.4', 'windows', async () => [release(version, offline)], '')).toBeNull()
})

it('本地测试用集成版也只查询 GitHub 正式版', async () => {
  const read = vi.fn(async () => [
    release('0.0.6-beta.2', platformAsset('0.0.6-beta.2', 'x64-offline.exe')),
    release('0.0.5', platformAsset('0.0.5', 'x64-offline.exe')),
  ])
  const update = await findAppUpdate('0.0.4-beta.1', 'windows-offline', read, 'qingcode/next', true)
  expect(read).toHaveBeenCalledExactlyOnceWith(github)
  expect(update).toMatchObject({ version: '0.0.5', assets: [{ source: 'GitHub' }] })
})
