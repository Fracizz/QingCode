import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorktreeCheckpoints } from './checkpoints'
import { CheckpointTree, digest } from './checkpointTree'
import { gitRoot, resetGitRootCache, runGit } from './run'

let dir: string
let cwd: string
let state: string
let store: WorktreeCheckpoints
let running: boolean
const chat = (agent: 'pi' | 'codex' | 'claude' = 'codex') => ({ agent, threadId: 't', cwd })
const file = (name: string) => path.join(cwd, name)
const git = async (...args: string[]) => (await runGit(cwd, ['-c', 'user.name=Test', '-c', 'user.email=a@example.invalid', ...args])).stdout
const read = (name: string) => fs.readFile(file(name), 'utf8')
const write = (name: string, data: string | Buffer = name) => fs.writeFile(file(name), data)
const refs = () => Promise.all([git('status', '--porcelain'), git('ls-files', '--stage'), git('reflog', '--all'), git('stash', 'list'), git('branch', '--show-current')])
const tree = () => new CheckpointTree(cwd, path.join(state, 'checkpoints', digest(cwd)))

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qn-checkpoint-')))
  cwd = path.join(dir, 'working tree')
  state = path.join(dir, 'state')
  running = false
  store = new WorktreeCheckpoints(state, () => running)
  await fs.mkdir(cwd)
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await write('.gitignore', 'ignored\n')
  await write('test', 'one\ntwo\n')
  await write('删除文件', 'deleted')
  await write('.gitattributes', '*.txt text eol=lf\n')
  await git('add', '.')
  await git('commit', '-m', 'base')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

describe('首条用户消息前的代码快照', () => {
  it('恢复增删改、重命名、二进制、中文名、CRLF、可执行位与链接，可撤销且不触碰用户索引或引用', async () => {
    await write('test', 'staged')
    await git('add', 'test')
    await write('test', 'working')
    await write('raw.txt', '1\r\n2\r\n')
    await write('二进制', Buffer.from([255, 0, 17]))
    if (process.platform !== 'win32') {
      await fs.symlink('test', file('link'))
      await fs.chmod(file('test'), 0o755)
    }
    const before = await refs()
    const snapshot = await store.prepare(chat())
    expect(snapshot).toBeDefined()
    await snapshot!.bind('turn')
    expect(await refs()).toEqual(before)
    await fs.rename(file('二进制'), file('renamed'))
    await write('test', 'new')
    await write('raw.txt', 'new')
    await fs.unlink(file('删除文件'))
    await write('新增')
    if (process.platform !== 'win32') {
      await fs.unlink(file('link'))
      await fs.symlink('新增', file('link'))
      await fs.chmod(file('test'), 0o644)
    }
    const after = await refs()
    const resumed = new WorktreeCheckpoints(state, () => false)
    const preview = await resumed.rewind(chat(), 'turn')
    expect(preview.filesChanged).toEqual(expect.arrayContaining(['二进制', 'renamed', 'raw.txt', 'test', '新增', '删除文件']))
    const { undoId } = await resumed.rewind(chat(), 'turn', preview.confirmation)
    expect(await refs()).toEqual(before)
    expect(await read('raw.txt')).toBe('1\r\n2\r\n')
    expect(await fs.readFile(file('二进制'))).toEqual(Buffer.from([255, 0, 17]))
    if (process.platform !== 'win32') {
      expect(await fs.readlink(file('link'))).toBe('test')
      expect((await fs.stat(file('test'))).mode & 0o100).toBeTruthy()
    }
    const undo = await resumed.rewind(chat(), 'turn', undefined, undoId)
    await resumed.rewind(chat(), 'turn', undo.confirmation, undoId)
    expect(await refs()).toEqual(after)
    expect(await read('raw.txt')).toBe('new')
  }, 30_000)

  it('排除被忽略、凭据、过大文件及嵌套仓库', async () => {
    await fs.mkdir(file('nested'))
    await git('-C', 'nested', 'init')
    for (const name of ['ignored', 'Auth.json', '.credentials.json', 'nested/example']) await write(name)
    await write('large', Buffer.alloc(8 * 1024 * 1024 + 1))
    const snapshot = await tree().capture(5000)
    expect((await runGit(cwd, ['ls-tree', '-r', '--name-only', snapshot.tree], { env: tree().env })).stdout.split('\n').filter(Boolean))
      .toEqual(['.gitattributes', '.gitignore', 'test', '删除文件'])
  })
})

it('拒绝活动工作区、过期预览、其他会话及快照时未保存的大文件', async () => {
  const snapshot = await store.prepare(chat())
  await snapshot!.bind('start')
  await (await store.prepare(chat('claude')))!.bind('m')
  await write('test', 'after')
  const preview = await store.rewind(chat(), 'start')
  expect(preview.shared).toBe(true)
  await expect(store.rewind(chat('pi'), 'start')).rejects.toThrow()
  running = true
  await expect(store.rewind(chat(), 'start', preview.confirmation)).rejects.toThrow('仍有任务')
  running = false
  await write('test', 'local edits')
  await expect(store.rewind(chat(), 'start', preview.confirmation)).rejects.toThrow('已变化')
  expect(await read('test')).toBe('local edits')
  await write('large', Buffer.alloc(8 * 1024 * 1024 + 1))
  await (await store.prepare(chat()))!.bind('next')
  await write('large', 'small')
  await expect(store.rewind(chat(), 'next')).rejects.toThrow()
  expect(await read('large')).toBe('small')
})

it('worktree 隔离，同一工作区合并在途快照，过期与工作区删除清理', async () => {
  const other = path.join(dir, 'worktree')
  await git('worktree', 'add', '--detach', other)
  const count = vi.spyOn(CheckpointTree.prototype, 'capture')
  const pending = await Promise.all([store.prepare(chat()), store.prepare(chat('pi'))])
  expect(count).toHaveBeenCalledTimes(1)
  await Promise.all(pending.map((item) => item!.bind('start')))
  expect(await store.list(chat())).toEqual({ turnIds: ['start'] })
  const branch = { ...chat(), cwd: other }
  expect(await store.list(branch)).toEqual({ turnIds: [] })
  await (await store.prepare(branch))!.bind('another')
  await store.remove(other)
  expect(await store.list(branch)).toEqual({ turnIds: [] })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 24 * 60 * 60_000)
  await store.clean()
  expect(await store.list(chat())).toEqual({ turnIds: [] })
  await expect(fs.stat(tree().dir)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('对象缺失、非 Git 目录、快照错误均不写工作区', async () => {
  expect(await store.prepare({ ...chat(), cwd: dir })).toBeUndefined()
  await write('untracked', 'private')
  await (await store.prepare(chat()))!.bind('start')
  const hash = (await git('hash-object', 'untracked')).trim()
  await fs.unlink(path.join(tree().dir, 'objects', hash.slice(0, 2), hash.slice(2)))
  await write('untracked', 'current')
  await expect(store.rewind(chat(), 'start')).rejects.toThrow()
  expect(await read('untracked')).toBe('current')
  vi.spyOn(CheckpointTree.prototype, 'capture').mockRejectedValue(new Error('failure'))
  expect(await store.prepare(chat())).toBeUndefined()
})

it('不会通过符号链接覆盖仓库外部的文件', async () => {
  if (process.platform === 'win32') return
  await fs.mkdir(file('folder'))
  await write('folder/outside', 'inside')
  await (await store.prepare(chat()))!.bind('start')
  await fs.rm(file('folder'), { recursive: true })
  await fs.writeFile(path.join(dir, 'outside'), 'outside')
  await fs.symlink(dir, file('folder'))
  await expect(store.rewind(chat(), 'start')).rejects.toThrow()
  expect(await fs.readFile(path.join(dir, 'outside'), 'utf8')).toBe('outside')
})

it('忽略规则变化时拒绝删除此前被忽略的内容，并保留未收录的子模块', async () => {
  await write('ignored', 'local')
  await fs.mkdir(file('sub'))
  await write('sub/file', 'submodule')
  const commit = (await git('rev-parse', 'HEAD')).trim()
  await git('update-index', '--add', '--cacheinfo', '160000,' + commit + ',sub')
  const snap = await store.prepare(chat())
  await snap!.bind('start')
  await write('sub/file', 'edited')
  await write('test', 'edit')
  const preview = await store.rewind(chat(), 'start')
  expect(preview.filesChanged).toEqual(['test'])
  await store.rewind(chat(), 'start', preview.confirmation)
  expect(await read('sub/file')).toBe('edited')
  await write('.gitignore', '')
  await expect(store.rewind(chat(), 'start')).rejects.toThrow()
  expect(await read('ignored')).toBe('local')
})

it('保存撤销点时不提前清除最早的回滚目标，清理后只剩 400 份', async () => {
  await write('test', 'at-start')
  await (await store.prepare(chat()))!.bind('start')
  const bookPath = path.join(tree().dir, 'checkpoints.json')
  const book = JSON.parse(await fs.readFile(bookPath, 'utf8'))
  const first = book.entries[0]
  for (let index = 1; index < 400; index++) book.entries.push({ ...first, id: String(index), turnId: String(index) })
  await fs.writeFile(bookPath, JSON.stringify(book))
  await write('test', 'changed')
  const preview = await store.rewind(chat(), 'start')
  const { undoId } = await store.rewind(chat(), 'start', preview.confirmation)
  expect(await read('test')).toBe('at-start')
  expect(JSON.parse(await fs.readFile(bookPath, 'utf8')).entries.length).toBe(400)
  const reopened = new WorktreeCheckpoints(state, () => false)
  expect((await reopened.rewind(chat(), 'start')).undoId).toBe(undoId)
})

it('超时后仍可发送且不把迟到的结果归到下一轮', async () => {
  await git('status')
  const original = tree()
  let finish!: (value: Awaited<ReturnType<typeof original.capture>>) => void
  const stalled = new Promise<Awaited<ReturnType<typeof original.capture>>>((resolve) => { finish = resolve })
  const capture = vi.spyOn(CheckpointTree.prototype, 'capture').mockImplementationOnce(() => stalled)
  const expired = store.prepare(chat())
  await vi.waitFor(() => expect(capture).toHaveBeenCalled())
  expect(await expired).toBeUndefined()
  finish({ tree: 'invalid', skipped: [] })
  await (await store.prepare(chat()))!.bind('real')
  expect(await store.list(chat())).toEqual({ turnIds: ['real'] })
})

it('嵌套在项目内的 daemon 状态目录不会成为快照内容', async () => {
  state = file('state')
  await fs.mkdir(state)
  await write('state/token', 'must-not-be-captured')
  const snapshot = await tree().capture(5000)
  const list = (await runGit(cwd, ['ls-tree', '-r', '--name-only', snapshot.tree], { env: tree().env })).stdout
  expect(list).not.toContain('state/')
  expect(list).toContain('test')
})

it('Claude SDK 原生回滚与同工作区的 Git 回滚、发送互斥', async () => {
  await (await store.prepare(chat()))!.bind('first')
  const release = await store.reserveRewind(cwd)
  expect(release).toBeDefined()
  await expect(store.prepare(chat('pi'))).rejects.toThrow('仍有任务')
  await expect(store.rewind(chat(), 'first')).rejects.toThrow('仍有任务')
  release!()
  expect(await store.prepare(chat('pi'))).toBeDefined()
  running = true
  await expect(store.reserveRewind(cwd)).rejects.toThrow('仍有任务')
})

it('同路径换库后拒绝旧快照、旧预览与撤销，冷启动后新仓库仍能独立保存和回滚', async () => {
  await write('test', 'old snapshot')
  await (await store.prepare(chat()))!.bind('first')
  await write('test', 'new content')
  const preview = await store.rewind(chat(), 'first')
  const { undoId } = await store.rewind(chat(), 'first', preview.confirmation)
  const undo = await store.rewind(chat(), 'first', undefined, undoId)
  // 只替换 .git，工作区路径、目录和所有文件内容不变，旧的树摘要也完全一致。
  await fs.rename(file('.git'), path.join(dir, 'old.git'))
  await git('init', '-b', 'main')
  await git('add', '.')
  await expect(store.rewind(chat(), 'first', undo.confirmation, undoId)).rejects.toThrow()
  expect(await read('test')).toBe('old snapshot')
  await write('test', 'new content')
  await expect(store.rewind(chat(), 'first', preview.confirmation)).rejects.toThrow()
  expect(await read('test')).toBe('new content')
  await write('unrelated')
  resetGitRootCache()
  const cold = new WorktreeCheckpoints(state, () => false)
  await cold.clean()
  expect(await cold.list(chat())).toEqual({ turnIds: [] })
  await expect(cold.rewind(chat(), 'first')).rejects.toThrow()
  await (await cold.prepare(chat()))!.bind('first')
  await write('test', 'new edit')
  const current = await cold.rewind(chat(), 'first')
  expect(current.filesChanged).toEqual(['test'])
  expect(current.undoId).toBeUndefined()
  await cold.rewind(chat(), 'first', current.confirmation)
  expect(await read('test')).toBe('new content')
  expect(await read('unrelated')).toBe('unrelated')
})

it('正常提交不使快照失效，缺少身份信息的旧记录不能回滚或冒认成新快照', async () => {
  await (await store.prepare(chat()))!.bind('t')
  await write('test', 'changed')
  await git('add', 'test')
  const next = (await git('commit-tree', (await git('write-tree')).trim(), '-p', 'HEAD', '-m', 'next')).trim()
  await git('update-ref', 'HEAD', next)
  expect((await store.rewind(chat(), 't')).filesChanged).toEqual(['test'])
  const bookPath = path.join(tree().dir, 'checkpoints.json')
  const book = JSON.parse(await fs.readFile(bookPath, 'utf8'))
  delete book.entries[0].repository
  await fs.writeFile(bookPath, JSON.stringify(book))
  expect(await store.list(chat())).toEqual({ turnIds: [] })
  await expect(store.rewind(chat(), 't')).rejects.toThrow()
  await (await store.prepare(chat()))!.bind('t')
  expect(await store.list(chat())).toEqual({ turnIds: ['t'] })
  expect((await store.rewind(chat(), 't')).filesChanged).toEqual([])
})

it('子目录变成独立仓库后不沿用缓存的外层根目录', async () => {
  const sub = { ...chat(), cwd: file('sub') }
  await fs.mkdir(sub.cwd)
  expect(await gitRoot(sub.cwd)).toBe(cwd)
  await (await store.prepare(sub))!.bind('outer')
  await git('-C', sub.cwd, 'init')
  expect(await store.list(sub)).toEqual({ turnIds: [] })
  await expect(store.rewind(sub, 'outer')).rejects.toThrow()
  await (await store.prepare(sub))!.bind('inner')
  expect(await store.list(sub)).toEqual({ turnIds: ['inner'] })
  expect(await store.list(chat())).toEqual({ turnIds: ['outer'] })
  const release = await store.reserveRewind(sub.cwd)
  await expect(store.prepare(sub)).rejects.toThrow('仍有任务')
  await expect(store.rewind(sub, 'inner')).rejects.toThrow('仍有任务')
  release!()
})

it('确认过程中换库不会写入新仓库，也不会将新仓库的状态登记为旧仓库撤销点', async () => {
  await (await store.prepare(chat()))!.bind('t')
  await write('test', 'manual edit')
  const { confirmation } = await store.rewind(chat(), 't')
  const original = CheckpointTree.prototype.preview
  vi.spyOn(CheckpointTree.prototype, 'preview').mockImplementationOnce(async function (this: CheckpointTree, now, to) {
    const preview = await original.call(this, now, to)
    await fs.rename(file('.git'), path.join(dir, 'old.git'))
    await git('init', '-b', 'main')
    return preview
  })
  await expect(store.rewind(chat(), 't', confirmation)).rejects.toThrow()
  expect(await read('test')).toBe('manual edit')
  const book = JSON.parse(await fs.readFile(path.join(tree().dir, 'checkpoints.json'), 'utf8'))
  expect(book.entries).toHaveLength(1)
})
