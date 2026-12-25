import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isAgentKind, type CheckpointChat, type CheckpointResult } from '@qn/protocol'
import { nativeAgentCwd } from '../paths'
import { WorkspaceError, type WorkspaceHandlers } from '../registry'
import { CheckpointTree, digest, type Snapshot } from './checkpointTree'
import { gitRoot } from './run'

const MAX_AGE = 30 * 24 * 60 * 60_000
const LIMIT = 400
const WAIT_MS = 2000
type Entry = CheckpointChat & Snapshot & { id: string; created: number; turnId?: string; undo?: true }
type Book = { root: string; entries: Entry[] }
export type PendingCheckpoint = { bind(turnId: string): Promise<void> }

const busy = () => new WorkspaceError('conflict', '工作区仍有任务在运行，请稍后再回滚')
const invalid = () => new WorkspaceError('not_found', '文件快照不完整或已失效')
const current = (entry: Entry) => Date.now() - entry.created <= MAX_AGE
const sameChat = (a: CheckpointChat, b: CheckpointChat) => a.agent === b.agent && a.threadId === b.threadId
const identifier = (id: unknown): id is string => typeof id === 'string' && !!id && id.length <= 1024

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
      const root = await gitRoot(chat.cwd).catch(() => undefined)
      if (!root || this.restoring.has(root)) throw busy()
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
    const root = await gitRoot(chat.cwd)
    if (!this.inFlight.has(id)) return
    let pending = this.capturing.get(root)
    if (!pending || Date.now() - pending.since > 100) {
      const task = this.serial(root, (tree) => tree.capture(WAIT_MS))
      pending = { task, since: Date.now() }
      this.capturing.set(root, pending)
      const clear = () => { if (this.capturing.get(root) === pending) this.capturing.delete(root) }
      void task.then(clear, clear)
    }
    const snapshot = await pending.task
    if (!this.inFlight.has(id)) return
    await this.serial(root, async (tree) => {
      const book = await this.read(tree)
      book.entries.push({ ...snapshot, ...chat, id, created: Date.now() })
      await this.save(tree, book)
    })
    return {
      bind: (turnId) => this.serial(root, async (tree) => {
        const book = await this.read(tree)
        const entry = book.entries.find((item) => item.id === id)
        if (!entry || entry.turnId || !identifier(turnId)) return
        // Codex 可能把请求追加到现有轮次，不能用追加前状态覆盖轮次起点。
        if (book.entries.some((item) => sameChat(item, chat) && item.turnId === turnId)) return
        entry.turnId = turnId
        await this.save(tree, book)
      }),
    }
  }

  async list(chat: CheckpointChat) {
    const root = await gitRoot(chat.cwd)
    return this.serial(root, async (tree) => {
      const { entries } = await this.read(tree)
      return { turnIds: entries.flatMap((entry) => current(entry) && sameChat(entry, chat) && entry.turnId && !entry.undo ? [entry.turnId] : []) }
    })
  }

  /** SDK 仍由 Claude 自己恢复文件，但要避免同一 Git 工作区上与其他 Agent 同时写入。 */
  async reserveRewind(cwd: string) {
    const root = await gitRoot(cwd).catch(() => undefined)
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
    const root = await gitRoot(chat.cwd)
    return this.serial(root, async (tree) => {
      if (this.restoring.has(root)) throw busy()
      this.checkIdle(root)
      const book = await this.read(tree)
      const target = book.entries.find((entry) => current(entry) && sameChat(entry, chat) && entry.turnId === turnId &&
        (undoId ? entry.undo && entry.id === undoId : !entry.undo))
      if (!target) throw invalid()
      const now = await tree.capture(15_000)
      const changes = await tree.preview(now, target)
      const shared = book.entries.some((item) => current(item) && !sameChat(item, chat))
      const result = { ...changes, shared, canRewind: true }
      const token = digest(JSON.stringify([target.id, now.tree, target.tree, shared]))
      if (!confirmation) {
        const undo = !undoId && book.entries.slice().reverse().find((entry) => entry.undo && current(entry) &&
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
        book.entries.push({ ...now, ...chat, id, created: Date.now(), turnId, undo: true })
        await this.save(tree, book, target.id)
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
