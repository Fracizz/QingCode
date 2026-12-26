import { promises as fs } from 'node:fs'
import { link, mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceContext } from '../registry'
import { cancelProjectSearch, listProjectFiles, previewProjectFile, previewTempHtml, previewTempImage, previewTempStyle, readProjectFile, searchProjectFiles } from './projectFiles'

const temp: string[] = []
afterEach(async () => {
  await Promise.all(temp.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'qn-project-files-'))
  temp.push(directory)
  const root = join(directory, 'workspace')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, '.codex'))
  await writeFile(join(root, '.codex', 'auth.json'), 'test fixture')
  await writeFile(join(root, 'src', 'Demo.ts'), 'abcdef')
  await writeFile(join(directory, 'outside'), 'unrelated')
  return { root, directory }
}

describe('项目只读文件', () => {
  it('按相对路径列出和搜索，并用版本校验分段下载', async () => {
    const { root } = await fixture()
    expect((await listProjectFiles({ root })).entries.map((entry) => entry.path)).toEqual(['src'])
    expect((await searchProjectFiles({ root, query: 'demo' })).entries.map((entry) => entry.path)).toEqual(['src/Demo.ts'])
    expect((await listProjectFiles({ root, path: '.codex', hidden: true })).entries).toEqual([])
    await expect(readProjectFile({ root, path: '.codex/auth.json' })).rejects.toMatchObject({ code: 'permission' })
    const first = await readProjectFile({ root, path: 'src/Demo.ts', length: 3 })
    expect(first).toMatchObject({ content: 'YWJj', length: 3, size: 6 })
    const second = await readProjectFile({ root, path: 'src/Demo.ts', offset: 3, version: first.version })
    expect(second).toMatchObject({ content: 'ZGVm', length: 3, version: first.version })
    await writeFile(join(root, 'src', 'Demo.ts'), 'changed')
    await expect(readProjectFile({ root, path: 'src/Demo.ts', offset: 3, version: first.version }))
      .rejects.toMatchObject({ code: 'conflict' })
  })

  it('拒绝绝对路径、父目录和符号链接', async () => {
    const { root, directory } = await fixture()
    await expect(readProjectFile({ root, path: '../outside' })).rejects.toMatchObject({ code: 'params' })
    await expect(readProjectFile({ root, path: '/etc/passwd' })).rejects.toMatchObject({ code: 'params' })
    await symlink(directory, join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readProjectFile({ root, path: 'external/outside' })).rejects.toMatchObject({ code: 'permission' })
    await expect(previewProjectFile({ root, path: '../outside' })).rejects.toMatchObject({ code: 'params' })
    await expect(previewProjectFile({ root, path: 'external/outside' })).rejects.toMatchObject({ code: 'permission' })
    expect((await listProjectFiles({ root })).entries.map((entry) => entry.path)).not.toContain('external')
  })

  it('只为命中的文件读取元数据，保留相对路径匹配、排序和截断', async () => {
    const { root } = await fixture()
    for (const name of ['c-hit.ts', 'b-hit.ts', 'a-hit.ts', 'other.ts']) await writeFile(join(root, 'src', name), name)
    const stat = vi.spyOn(fs, 'lstat')
    try {
      const result = await searchProjectFiles({ root, query: 'SRC/a-hit', limit: 1 })
      expect(result).toMatchObject({ entries: [{ path: 'src/a-hit.ts', size: 8 }], truncated: false })
      expect(stat.mock.calls.map(([file]) => file)).toEqual([join(root, 'src'), join(root, 'src', 'a-hit.ts')])
      stat.mockClear()
      const truncated = await searchProjectFiles({ root, query: 'hit', limit: 1 })
      expect(truncated).toMatchObject({ entries: [{ path: 'src/a-hit.ts' }], truncated: true })
      expect(stat.mock.calls.map(([file]) => file)).toEqual([join(root, 'src'), join(root, 'src', 'a-hit.ts'), join(root, 'src', 'b-hit.ts')])
    } finally {
      stat.mockRestore()
    }
  })

  it('取消先到时阻止搜索，并可终止当前连接正在扫描的请求', async () => {
    const { root } = await fixture()
    const session = (clientId: number): WorkspaceContext => ({ clientId, emit() {}, onClose() {}, log() {} })
    const ctx = session(1)
    const params = { root, query: 'Demo', searchId: 'same-id' }
    await cancelProjectSearch(params, ctx)
    await expect(searchProjectFiles(params, ctx)).rejects.toMatchObject({ code: 'cancelled' })
    await expect(searchProjectFiles(params, session(2))).resolves.toMatchObject({ entries: [{ path: 'src/Demo.ts' }] })

    let start!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { start = resolve })
    const released = new Promise<void>((resolve) => { release = resolve })
    const lstat = fs.lstat
    const stat = vi.spyOn(fs, 'lstat').mockImplementation((async (path: string) => {
      start()
      await released
      return lstat(path)
    }) as typeof fs.lstat)
    const active = { ...params, searchId: 'active-id' }
    const outcome = expect(searchProjectFiles(active, ctx)).rejects.toMatchObject({ code: 'cancelled' })
    try {
      await started
      await cancelProjectSearch(active, ctx)
      release()
      await outcome
      expect(stat).toHaveBeenCalledTimes(1)
    } finally {
      release()
      stat.mockRestore()
    }
  })

  it('预览复用项目边界和凭据保护，并保留文本续读与图片编码', async () => {
    const { root } = await fixture()
    await writeFile(join(root, 'src', 'auth.json'), 'synthetic fixture')
    await writeFile(join(root, 'src', '.credentials.json'), 'synthetic fixture')
    await writeFile(join(root, 'src', 'image.png'), Buffer.from([0, 1, 255]))
    await expect(previewProjectFile({ root, path: 'src/Demo.ts', offset: 2, length: 3 }))
      .resolves.toMatchObject({ content: 'cde', encoding: 'utf8', offset: 2, truncated: true })
    await expect(previewProjectFile({ root, path: 'src/image.png', encoding: 'base64' }))
      .resolves.toMatchObject({ content: 'AAH/', encoding: 'base64', truncated: false })
    for (const path of ['.codex/auth.json', 'src/auth.json', 'src/.credentials.json']) {
      await expect(previewProjectFile({ root, path })).rejects.toMatchObject({ code: 'permission' })
    }
  })

  it('临时图片只读本用户的完整栅格图片并限制大小和链接', async () => {
    const { root, directory } = await fixture()
    const path = join(root, 'preview.png')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=', 'base64')
    await writeFile(path, png)
    await expect(previewTempImage({ path })).resolves.toMatchObject({
      path, content: png.toString('base64'), encoding: 'base64', offset: 0, truncated: false,
    })
    await expect(previewTempImage({ path: join(parse(root).root, 'other', 'preview.png') }))
      .rejects.toMatchObject({ code: 'permission' })
    await expect(previewTempImage({ path: join(root, 'image.svg') })).rejects.toMatchObject({ code: 'permission' })
    const disguised = join(root, 'text.png')
    await writeFile(disguised, 'not an image')
    await expect(previewTempImage({ path: disguised })).rejects.toMatchObject({ code: 'permission' })
    await symlink(root, join(directory, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(previewTempImage({ path: join(directory, 'alias', 'preview.png') })).rejects.toMatchObject({ code: 'permission' })
    await link(path, join(root, 'hard-link.png'))
    await expect(previewTempImage({ path })).rejects.toMatchObject({ code: 'permission' })
    const large = join(root, 'large.png')
    await writeFile(large, png)
    await truncate(large, 5 * 1024 * 1024 + 1)
    await expect(previewTempImage({ path: large })).rejects.toMatchObject({ code: 'too_large' })
  })

  it('临时 HTML 可在文件生成后分段预览，拒绝临时目录外的路径及链接', async () => {
    const { root, directory } = await fixture()
    const report = join(root, 'compare.html')
    const head = '<h1>对比</h1>'
    const tail = '<p>第二段</p>'
    const offset = Buffer.byteLength(head)
    await expect(previewTempHtml({ path: report })).rejects.toMatchObject({ code: 'not_found' })
    await writeFile(report, head + tail)
    const first = await previewTempHtml({ path: report, length: offset })
    expect(first).toMatchObject({ path: report, content: head, encoding: 'utf8', length: offset, truncated: true })
    await expect(previewTempHtml({ path: report, offset })).resolves.toMatchObject({
      path: report, content: tail, offset, mtimeMs: first.mtimeMs, truncated: false,
    })

    await expect(previewTempHtml({ path: join(parse(root).root, 'other', 'compare.html'), root })).rejects.toMatchObject({ code: 'permission' })
    await expect(previewTempHtml({ path: join(root, '.codex', 'auth.json') })).rejects.toMatchObject({ code: 'permission' })
    await symlink(root, join(directory, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(previewTempHtml({ path: join(directory, 'alias', 'compare.html') })).rejects.toMatchObject({ code: 'permission' })
    await link(report, join(root, 'hard-link.html'))
    await expect(previewTempHtml({ path: report })).rejects.toMatchObject({ code: 'permission' })
  })

  it('临时 CSS 要求已有 HTML，样式表限于所在目录及子目录，两个文件均拒绝链接', async () => {
    const { directory, root } = await fixture()
    const htmlPath = join(root, 'page.html')
    const path = join(root, 'src', 'main.css')
    await writeFile(path, 'p { color: green }')
    await expect(previewTempStyle({ path, htmlPath })).rejects.toMatchObject({ code: 'not_found' })
    await writeFile(htmlPath, '<link rel="stylesheet" href="src/main.css">')
    await expect(previewTempStyle({ path, htmlPath })).resolves.toMatchObject({
      encoding: 'utf8', content: 'p { color: green }', truncated: false,
    })
    for (const denied of [join(directory, 'other.css'), join(root, 'src', 'Demo.ts')]) {
      await expect(previewTempStyle({ path: denied, htmlPath })).rejects.toMatchObject({ code: 'permission' })
    }
    await symlink(join(root, 'src'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(previewTempStyle({ path: join(root, 'alias', 'main.css'), htmlPath })).rejects.toMatchObject({ code: 'permission' })
    await link(htmlPath, join(root, 'alias.html'))
    await expect(previewTempStyle({ path, htmlPath })).rejects.toMatchObject({ code: 'permission' })
  })

  it.runIf(process.platform === 'win32')('接受旧版 SFTP 形式的 Windows 项目根', async () => {
    const { root } = await fixture()
    const sftpRoot = `/${root.replace(/\\/g, '/')}`
    expect((await listProjectFiles({ root: sftpRoot })).entries.map((entry) => entry.path)).toEqual(['src'])
    expect((await readProjectFile({ root: sftpRoot, path: 'src/Demo.ts' })).content).toBe('YWJjZGVm')
  })
})
