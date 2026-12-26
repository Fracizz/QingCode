import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isAgentKind, type CheckpointChat, type CheckpointResult } from '@qn/protocol'
import { nativeAgentCwd } from '../paths'
import { WorkspaceError, type WorkspaceHandlers } from '../registry'
import { CheckpointTree, digest, type Snapshot } from './checkpointTree'
import { gitRoot, runGit } from './run'

const MAX_AGE = 30 * 24 * 60 * 60_000
const LIMIT = 400
const WAIT_MS = 2000
type Entry = CheckpointChat & Snapshot & { id: string; repository: string; created: number; turnId?: string; undo?: true }
type Book = { root: string; entries: Entry[] }
export type PendingCheckpoint = { bind(turnId: string): Promise<void> }

const busy = () => new WorkspaceError('conflict', '工作区仍有任务在运行，请稍后再回滚')
const invalid = () => new WorkspaceError('not_found', '文件快照不完整或已失效')
const current = (entry: Entry) => Date.now() - entry.created <= MAX_AGE
const sameChat = (a: CheckpointChat, b: CheckpointChat) => a.agent === b.agent && a.threadId === b.threadId
const identifier = (id: unknown): id is string => typeof id === 'string' && !!id && id.length <= 1024

// 路径可以被另一个仓库复用，子目录也可能刚变成独立仓库。每次实际查 Git，不能复用面板的根目录缓存。
async function workspace(cwd: string) {
  const git = await runGit(nativeAgentCwd(cwd), ['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-common-dir'], { readOnly: true, timeoutMs: WAIT_MS })
  const paths = git.stdout.split(/\r?\n/)
  if (git.truncated || paths.pop() !== '' || paths.length !== 3 || !paths.every(path.isAbsolute)) throw invalid()
  const root = path.resolve(paths[0]!)
  // 工作区、独立 worktree 元数据和公共仓库均须相同。提交会改变 HEAD 与目录修改时间，不能用它们标识仓库。
  const identities = await Promise.all([...new Set(paths)].map(async (dir) => {
    const info = await fs.stat(dir, { bigint: true })
    if (!info.isDirectory() || !info.ino) throw invalid()
    return [dir, String(info.dev), String(info.ino), String(info.birthtimeNs)]
  }))
  return { root, repository: digest(JSON.stringify(identities)) }
}

// 无身份的旧快照仍按原期限清理，不将其归给恰好占用同一路径的新仓库。
const available = (book: Book, repository: string) => book.entries.filter((item) => item.repository === repository && current(item))

function address(p: Record<string, unknown>) {
  if (!isAgentKind(p.agent) || !identifier(p.threadId) || typeof p.cwd !== 'string' || !path.isAbsolute(p.cwd)) throw invalid()
  return { agent: p.agent, threadId: p.threadId, cwd: p.cwd }
}

export class WorktreeCheckpoints {
  private readonly base: string
  private readonly queue = new Map<string, Promise<unknown>>()
  private readonly capturing = new Map<string, { since: number; task: Promise<Snapshot> }>()
  private readonly restoring = new Set<string>()
  private readonly inFlight = new Set<string>()

  constructor(stateDir: string, private readonly active: (root: string) => boolean, private readonly idle: () => void = () => {}) {
    this.base = path.join(stateDir, 'checkpoints')
  }

  get writing() { return !!(this.restoring.size || this.inFlight.size) }

  private serial<T>(root: string, action: (tree: CheckpointTree) => Promise<T>) {
    const run = async () => action(new CheckpointTree(root, path.join(this.base, digest(root))))
    const next = (this.queue.get(root) ?? Promise.resolve()).then(run, run)
    this.queue.set(root, next)
    const done = () => { if (this.queue.get(root) === next) this.queue.delete(root) }
    void next.then(done, done)
    return next
  }

  private async read(tree: CheckpointTree): Promise<Book> {
    try {
      const book = JSON.parse(await fs.readFile(path.join(tree.dir, 'checkpoints.json'), 'utf8')) as Book
      if (book.root !== tree.root || !Array.isArray(book.entries)) throw invalid()
      return book
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root: tree.root, entries: [] }
      throw error
    }
  }

  private async save(tree: CheckpointTree, book: Book, keep?: string) {
    const before = book.entries.length
    book.entries = book.entries.filter(current)
    // 恰好回滚最老一份时，写入撤销点也不能先把它的对象清理掉。
    while (book.entries.length > LIMIT) book.entries.splice(book.entries[0]?.id === keep ? 1 : 0, 1)
    const file = path.join(tree.dir, 'checkpoints.json')
    await fs.writeFile(file + '.tmp', JSON.stringify(book), { mode: 0o600 })
    await fs.rename(file + '.tmp', file)
    if (before > book.entries.length) await tree.prune(book.entries.map((entry) => entry.tree)).catch(() => {})
  }

  async clean(prune = false) {
    const names = await fs.readdir(this.base).catch(() => [])
    for (const name of names) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue
      const dir = path.join(this.base, name)
      try {
        const { root } = JSON.parse(await fs.readFile(path.join(dir, 'checkpoints.json'), 'utf8')) as Book
        if (typeof root !== 'string' || digest(root) !== name) continue
        await this.serial(root, async (tree) => {
          const book = await this.read(tree)
          if (!book.entries.some(current)) await fs.rm(dir, { recursive: true, force: true })
          else if (!book.entries.every(current)) await this.save(tree, book)
          // 取消的预览和超时的快照可能留下无引用对象。每天清理一次，不拖慢发送。
          else if (prune) await tree.prune(book.entries.map((entry) => entry.tree))
        })
      } catch { /* 单个工作区无法访问不影响其余快照。 */ }
    }
  }

  async remove(root: string) {
    await this.serial(root, (tree) => fs.rm(tree.dir, { recursive: true, force: true }))
  }

  /** 只等有限时间。失败或超时时不关联轮次，仍发出原请求。 */
  async prepare(chat: CheckpointChat): Promise<PendingCheckpoint | undefined> {
    if (this.restoring.size) {
      const location = await workspace(chat.cwd).catch(() => undefined)
      if (!location || this.restoring.has(location.root)) throw busy()
    }
    const id = randomUUID()
    this.inFlight.add(id)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), WAIT_MS) })
      return await Promise.race([expired, this.capture(chat, id).catch(() => undefined)])
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(id)
      this.idle()
    }
  }

  private async capture(chat: CheckpointChat, id: string): Promise<PendingCheckpoint | undefined> {
    if (!path.isAbsolute(nativeAgentCwd(chat.cwd))) return
    const { root, repository } = await workspace(chat.cwd)
    if (!this.inFlight.has(id)) return
    let pending = this.capturing.get(repository)
    if (!pending || Date.now() - pending.since > 100) {
      const task = this.serial(root, (tree) => tree.capture(WAIT_MS))
      pending = { task, since: Date.now() }
      this.capturing.set(repository, pending)
      const clear = () => { if (this.capturing.get(repository) === pending) this.capturing.delete(repository) }
      void task.then(clear, clear)
    }
    const snapshot = await pending.task
    if (!this.inFlight.has(id)) return
    await this.serial(root, async (tree) => {
      if ((await workspace(chat.cwd)).repository !== repository) throw invalid()
      const book = await this.read(tree)
      book.entries.push({ ...snapshot, ...chat, id, repository, created: Date.now() })
      await this.save(tree, book)
    })
    return {
      bind: (turnId) => this.serial(root, async (tree) => {
        const book = await this.read(tree)
        const entries = available(book, repository)
        const entry = entries.find((item) => item.id === id)
        if (!entry || entry.turnId || !identifier(turnId)) return
        // Codex 可能把请求追加到现有轮次，不能用追加前状态覆盖轮次起点。
        if (entries.some((item) => sameChat(item, chat) && item.turnId === turnId)) return
        entry.turnId = turnId
        await this.save(tree, book)
      }),
    }
  }

  async list(chat: CheckpointChat) {
    const { root, repository } = await workspace(chat.cwd)
    return this.serial(root, async (tree) => {
      const entries = available(await this.read(tree), repository)
      return { turnIds: entries.flatMap((entry) => sameChat(entry, chat) && entry.turnId && !entry.undo ? [entry.turnId] : []) }
    })
  }

  /** SDK 仍由 Claude 自己恢复文件，但要避免同一 Git 工作区上与其他 Agent 同时写入。 */
  async reserveRewind(cwd: string) {
    // 旧版 Git 不能生成工作区快照时，仍尽量保护 SDK 的原生回滚。
    const root = await workspace(cwd).then((location) => location.root, () => gitRoot(cwd)).catch(() => undefined)
    if (!root) return
    this.checkIdle(root)
    if (this.restoring.has(root)) throw busy()
    this.restoring.add(root)
    return () => {
      this.restoring.delete(root)
      this.idle()
    }
  }

  private checkIdle(root: string) {
    if (this.inFlight.size || this.active(root)) throw busy()
  }

  async rewind(chat: CheckpointChat, turnId: string, confirmation?: string, undoId?: string): Promise<CheckpointResult> {
    const { root, repository } = await workspace(chat.cwd)
    return this.serial(root, async (tree) => {
      if (this.restoring.has(root)) throw busy()
      this.checkIdle(root)
      const book = await this.read(tree)
      const entries = available(book, repository)
      const target = entries.find((entry) => sameChat(entry, chat) && entry.turnId === turnId &&
        (undoId ? entry.undo && entry.id === undoId : !entry.undo))
      if (!target) throw invalid()
      const now = await tree.capture(15_000)
      const changes = await tree.preview(now, target)
      // 快照与预览期间也可能换库，不能把新仓库的文件登记为旧仓库的撤销点。
      if ((await workspace(chat.cwd)).repository !== repository) throw invalid()
      const shared = entries.some((item) => !sameChat(item, chat))
      const result = { ...changes, shared, canRewind: true }
      const token = digest(JSON.stringify([repository, target.id, now.tree, target.tree, shared]))
      if (!confirmation) {
        const undo = !undoId && entries.reverse().find((entry) => entry.undo &&
          sameChat(entry, chat) && entry.turnId === turnId)
        return { ...result, confirmation: token, ...(undo && undo.tree !== now.tree ? { undoId: undo.id } : {}) }
      }
      if (confirmation !== token || !changes.filesChanged.length) throw new WorkspaceError('conflict', '工作区已变化，请重新检查')
      if (this.restoring.has(root)) throw busy()
      this.checkIdle(root)
      this.restoring.add(root)
      try {
        const id = randomUUID()
        // 落盘失败绝不写工作区。撤销也先走完整预览和二次确认。
        book.entries.push({ ...now, ...chat, id, repository, created: Date.now(), turnId, undo: true })
        await this.save(tree, book, target.id)
        if ((await workspace(chat.cwd)).repository !== repository) throw invalid()
        this.checkIdle(root)
        await tree.restore(now, target)
        return { ...result, undoId: id }
      } finally {
        this.restoring.delete(root)
        this.idle()
      }
    })
  }

  readonly handlers: WorkspaceHandlers = {
    'git.checkpoint.list': async (p) => this.list(address(p)),
    'git.checkpoint.rewind': async (p) => {
      if (!identifier(p.turnId) || (p.undoId !== undefined && !identifier(p.undoId)) ||
          (p.confirmation !== undefined && !identifier(p.confirmation))) throw invalid()
      return this.rewind(address(p), p.turnId, p.confirmation, p.undoId)
    },
  }
}
