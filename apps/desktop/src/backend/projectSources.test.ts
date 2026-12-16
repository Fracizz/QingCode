import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Project } from '../shared/backendApi'
import { scanProjectSources, type ProjectSourcePaths } from './projectSources'

let root = ''
let paths: ProjectSourcePaths

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-project-sources-'))
  paths = { home: join(root, 'home'), codexHome: join(root, 'codex-home'), cursorUser: join(root, 'cursor') }
  await mkdir(paths.home)
  await mkdir(paths.codexHome)
})

afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

async function directory(...names: string[]): Promise<string> {
  const path = join(root, ...names)
  await mkdir(path, { recursive: true })
  return path
}

async function cursorWorkspace(id: string, workspace: unknown) {
  const dir = await directory('cursor', 'workspaceStorage', id)
  await writeFile(join(dir, 'workspace.json'), JSON.stringify(workspace))
}

function codexState(threads: Array<[string, number]>, projects: Array<{ name: string; updatedAt: number; roots: string[] }> | null = [], version = 5) {
  const db = new DatabaseSync(join(paths.codexHome, `state_${version}.sqlite`))
  db.exec('CREATE TABLE threads (id INTEGER PRIMARY KEY, cwd TEXT, updated_at INTEGER)')
  for (const thread of threads) db.prepare('INSERT INTO threads (cwd, updated_at) VALUES (?, ?)').run(...thread)
  if (projects) {
    db.exec('CREATE TABLE projects (id INTEGER, name TEXT, updated_at_ms INTEGER); CREATE TABLE project_roots (project_id INTEGER, position INTEGER, path TEXT)')
    projects.forEach(({ name, updatedAt, roots }, id) => {
      db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(id, name, updatedAt)
      roots.forEach((path, position) => db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run(id, position, path))
    })
  }
  return db
}

const scan = (saved: Project[] = []) => scanProjectSources(paths, saved)

it('两个来源都没有数据时返回空列表', async () => {
  expect(await scan()).toEqual({ projects: [], missing: 0, remote: 0 })
})

it('合并 Codex 与 Cursor 的同一目录，按最近使用排序并标出仓库与已添加项目', async () => {
  const shared = await directory('work', 'shared')
  const plain = await directory('work', 'plain')
  await directory('work', 'shared', '.git')
  codexState([[shared, 1_000], [shared, 2_000], [plain, 3_000], [join(root, 'gone'), 1]], [{ name: '共享库', updatedAt: 5, roots: [shared] }]).close()
  await cursorWorkspace('a', { folder: pathToFileURL(shared).href })

  const result = await scan([{ id: 'p', targetId: 'local', name: 'plain', path: plain, lastOpenedAt: 0, trusted: true }])
  expect(result.projects).toMatchObject([
    { name: '共享库', sources: ['codex', 'cursor'], isRepo: true, added: false },
    { name: 'plain', sources: ['codex'], lastUsedAt: 3_000_000, isRepo: false, added: true },
  ])
  expect(result.missing).toBe(1)
})

it('跳过主目录、磁盘根目录与 Agent 管理的目录，远程目录只计数', async () => {
  const managed = await directory('home', '.cursor', 'worktrees', 'x')
  const codexWorktree = await directory('codex-home', 'worktrees', 'y')
  codexState([[paths.home, 1], [parse(root).root, 1], [managed, 1], [codexWorktree, 1]]).close()
  await cursorWorkspace('ssh', { folder: 'vscode-remote://ssh-remote%2Bdev/srv/app' })
  await cursorWorkspace('broken', 'not a workspace')
  expect(await scan()).toEqual({ projects: [], missing: 0, remote: 1 })
})

it('展开多目录工作区，容许注释和尾逗号', async () => {
  await directory('work', 'api')
  const web = await directory('work', 'web')
  const file = join(root, 'work', 'all.code-workspace')
  await writeFile(file, `{
    // 注释
    "folders": [{ "path": "api" }, { "uri": "${pathToFileURL(web).href}" },],
  }`)
  await cursorWorkspace('multi', { workspace: pathToFileURL(file).href })
  expect((await scan()).projects.map(({ name }) => name).sort()).toEqual(['api', 'web'])
})

it('读取 Codex 正在写入的 WAL；空闲时不在 Codex 目录留下文件', async () => {
  const first = await directory('work', 'first')
  const second = await directory('work', 'second')
  const db = codexState([[first, 1]])
  db.exec('PRAGMA journal_mode = WAL')
  db.prepare('INSERT INTO threads (cwd, updated_at) VALUES (?, ?)').run(second, 2)
  try {
    expect((await scan()).projects.map(({ name }) => name)).toEqual(['second', 'first'])
  } finally {
    db.close()
  }
  const before = await readdir(paths.codexHome)
  expect((await scan()).projects).toHaveLength(2)
  expect(await readdir(paths.codexHome)).toEqual(before)
})

it('旧版 Codex 没有项目表或没有数据库时，仍读取对话目录与已保存的工作区', async () => {
  const threadDir = await directory('work', 'thread')
  const saved = await directory('work', 'saved')
  await writeFile(join(paths.codexHome, '.codex-global-state.json'), JSON.stringify({ 'electron-saved-workspace-roots': [saved, 1] }))
  expect((await scan()).projects.map(({ name }) => name)).toEqual(['saved'])
  codexState([[threadDir, 9]], null, 4).close()
  expect((await scan()).projects.map(({ name }) => name)).toEqual(['thread', 'saved'])
})
