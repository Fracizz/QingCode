import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fsFindRepos, parseRepoScanParams, scanRepos } from './repos'

const temp: string[] = []
afterEach(async () => {
  await Promise.all(temp.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'qn-find-repos-'))
  temp.push(root)
  // 前端是普通仓库，后端用 .git 文件模拟 worktree，services 下再嵌一层。
  await mkdir(join(root, 'frontend', '.git'), { recursive: true })
  await mkdir(join(root, 'frontend', 'packages', 'inner', '.git'), { recursive: true })
  await mkdir(join(root, 'backend'), { recursive: true })
  await writeFile(join(root, 'backend', '.git'), 'gitdir: /elsewhere')
  await mkdir(join(root, 'services', 'billing', '.git'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'pkg', '.git'), { recursive: true })
  await mkdir(join(root, '.cache', 'hidden', '.git'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  return root
}

describe('扫描父目录下的 Git 仓库', () => {
  it('按层级列出仓库，跳过隐藏和依赖目录，不进入仓库内部', async () => {
    const root = await fixture()
    const result = await fsFindRepos({ path: root })
    expect(result.isRepo).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.repos.map(({ path, name, depth }) => [path, name, depth])).toEqual([
      [join(root, 'backend'), 'backend', 1],
      [join(root, 'frontend'), 'frontend', 1],
      [join(root, 'services', 'billing'), 'billing', 2],
    ])
  })

  it('所选目录自身是仓库时如实标记', async () => {
    const root = await fixture()
    await mkdir(join(root, '.git'))
    expect((await fsFindRepos({ path: root })).isRepo).toBe(true)
  })

  it('不跟随符号链接', async () => {
    const root = await fixture()
    const outside = await mkdtemp(join(tmpdir(), 'qn-find-repos-out-'))
    temp.push(outside)
    await mkdir(join(outside, 'linked', '.git'), { recursive: true })
    // Windows 上 junction 不需要管理员权限。
    await symlink(join(outside, 'linked'), join(root, 'linked'), 'junction')
    const names = (await fsFindRepos({ path: root })).repos.map(({ name }) => name)
    expect(names).not.toContain('linked')
  })

  it('深度与数量受上限约束，超出数量时标记截断', async () => {
    const root = await fixture()
    expect((await fsFindRepos({ path: root, maxDepth: 1 })).repos.map(({ name }) => name)).toEqual(['backend', 'frontend'])
    const limited = await fsFindRepos({ path: root, limit: 1 })
    expect(limited.repos).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })

  it('超时后返回已找到的部分', async () => {
    let clock = 0
    const dirent = (name: string, dir = true) => ({ name, isDirectory: () => dir })
    const tree: Record<string, ReturnType<typeof dirent>[]> = {
      '/w': [dirent('a'), dirent('b')],
      '/w/a': [dirent('.git')],
      '/w/b': [dirent('.git')],
    }
    const result = await scanRepos('/w', 3, 10, {
      readDir: async (dir) => (tree[dir.replace(/\\/g, '/')] ?? []) as never,
      // 每读一次目录前进 3 秒，第二个仓库开始前超过 5 秒上限。
      now: () => (clock += 3_000),
    })
    expect(result.repos.map(({ name }) => name)).toEqual(['a'])
    expect(result.truncated).toBe(true)
  })

  it('参数校验与上限归一', () => {
    expect(() => parseRepoScanParams({ path: 'relative' })).toThrow()
    const root = process.platform === 'win32' ? 'C:\\w' : '/w'
    expect(parseRepoScanParams({ path: root, maxDepth: 99, limit: 9999 })).toEqual({ path: root, maxDepth: 5, limit: 200 })
    expect(parseRepoScanParams({ path: root, maxDepth: -1, limit: 1.5 })).toEqual({ path: root, maxDepth: 3, limit: 200 })
  })
})
