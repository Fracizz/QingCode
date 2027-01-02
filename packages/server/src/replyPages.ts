import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isAgentKind, type FsReadResult, type ReplyPageSource } from '@qn/protocol'
import { MAX_INLINE_HTML_BYTES, parseInlineHtmlReference } from '../../codex-client/src/inlineHtml'
import { VISUALIZE_REFERENCE_PREFIX } from '../../codex-client/src/visualizeReference'
import { asRecord, scalarText, type Json } from './agentV2'
import { withReadFile } from './workspace/fs/io'
import { parseReadParams, requireAbsolutePath } from './workspace/fs/logic'
import { fsRead, previewOpenFile } from './workspace/fs/ops'
import { isTempFile, previewProjectFile, previewTempHtml, projectFilePath } from './workspace/fs/projectFiles'
import { nativeAgentCwd, normalizePathForCompare } from './workspace/paths'
import type { WorkspaceHandler, WorkspaceHandlers } from './workspace/registry'

/** path 为回复里写的路径，real 为保存时的真实路径，手机的读取范围按 real 判断。 */
type Page = { path: string; real: string; temp: boolean; item: string; file: string }
type Match = (params: Json) => ((page: Page) => boolean) | Promise<(page: Page) => boolean>
type Call = { method: string; threadId: string; ephemeral?: boolean }

const PAGES_PER_REPLY = 16
const STORE_LIMIT_BYTES = 512 * 1024 * 1024

const pathKey = (value: string) => process.platform === 'win32' ? normalizePathForCompare(value) : path.normalize(value)
const isPage = (value: unknown): value is Page => {
  const page = asRecord(value)
  return !!page && typeof page.path === 'string' && typeof page.real === 'string' && typeof page.temp === 'boolean' &&
    typeof page.item === 'string' && typeof page.file === 'string' && /^[\da-f]{64}\.html$/.test(page.file)
}

/** 回复中显示的网页多在系统临时目录。回复完成时存一份，原文件清理或改写后仍显示当时的内容，随对话删除。 */
export class ReplyPages {
  private readonly dir: string
  private readonly ephemeral = new Set<string>()
  // 依次保存、复制和删除，读取等前面的操作完成。
  private work: Promise<unknown> = Promise.resolve()

  constructor(stateDir: string, private readonly log: (message: string) => void, private readonly limit = STORE_LIMIT_BYTES) {
    this.dir = path.join(stateDir, 'reply-pages')
  }

  notification(agent: string, msg: Json): void {
    const params = asRecord(msg.params)
    if (!params || typeof params.threadId !== 'string') return
    if (msg.method === 'thread/deleted') return this.remove(agent, params.threadId)
    const folder = this.folder(agent, params.threadId)
    const item = asRecord(params.item)
    if (msg.method !== 'item/completed' || item?.type !== 'agentMessage' || typeof item.text !== 'string' ||
        this.ephemeral.has(folder)) return
    const { text } = item
    if (!text.includes(' "inline")') && !text.includes(VISUALIZE_REFERENCE_PREFIX)) return
    const paths = [...new Set(text.split(/\r?\n/).flatMap((line) => parseInlineHtmlReference(line)?.path ?? []))].slice(0, PAGES_PER_REPLY)
    if (paths.length) this.run(() => this.save(folder, scalarText(item.id), paths))
  }

  response(agent: string, call: Call, raw: unknown): void {
    if (call.method === 'thread/delete') return this.remove(agent, call.threadId)
    if (call.method !== 'thread/fork' && call.method !== 'thread/start') return
    const id = scalarText(asRecord(asRecord(raw)?.thread)?.id)
    if (!id) return
    const target = this.folder(agent, id)
    if (call.ephemeral) this.ephemeral.add(target)
    else if (call.method === 'thread/fork' && id !== call.threadId) this.run(() => this.copy(this.folder(agent, call.threadId), target))
  }

  /** 读取带有回复来源时优先返回副本，没有副本时照常读取原文件。 */
  readonly handlers: WorkspaceHandlers = {
    'fs.read': this.reader(fsRead, (params) => {
      const requested = pathKey(nativeAgentCwd(requireAbsolutePath(params.path)))
      return (page) => pathKey(page.path) === requested
    }),
    'fs.temp.htmlPreview': this.reader(previewTempHtml, (params) => {
      const requested = pathKey(nativeAgentCwd(requireAbsolutePath(params.path)))
      return (page) => page.temp && pathKey(page.path) === requested
    }),
    'fs.project.preview': this.reader(previewProjectFile, async (params) => {
      const requested = pathKey(await projectFilePath(params))
      return (page) => pathKey(page.real) === requested
    }),
  }

  /** 总量超过上限时从最久没有新网页的对话开始清理。 */
  prune(): Promise<void> {
    return this.run(async () => {
      const threads = await Promise.all((await this.names(this.dir)).map(async (name) => {
        const dir = path.join(this.dir, name)
        const stats = await Promise.all((await this.names(dir)).map((file) => fs.stat(path.join(dir, file))))
        return { dir, size: stats.reduce((sum, stat) => sum + stat.size, 0), at: Math.max(0, ...stats.map((stat) => stat.mtimeMs)) }
      }))
      let total = threads.reduce((sum, { size }) => sum + size, 0)
      for (const { dir, size } of threads.sort((a, b) => a.at - b.at)) {
        if (total <= this.limit) break
        await fs.rm(dir, { recursive: true, force: true })
        total -= size
      }
    })
  }

  private reader(live: WorkspaceHandler, match: Match): WorkspaceHandler {
    return async (params, ctx) => {
      const reply = this.source(params.reply)
      if (reply) {
        await this.work
        const saved = await this.read(reply, params, match).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && error.code !== 'not_found') this.log(`reply page read failed: ${error.code ?? 'unknown'}`)
          return undefined
        })
        if (saved) return saved
      }
      return live(params, ctx)
    }
  }

  private async read({ agent, threadId, itemId }: ReplyPageSource, params: Json, match: Match): Promise<FsReadResult | undefined> {
    const folder = this.folder(agent, threadId)
    const index = await this.index(folder)
    if (!index.length) return undefined
    const pages = index.filter(await match(params))
    // 部分 Agent 的历史消息标识与实时不同，找不到对应回复时取这个对话里最后保存的一份。
    const page = pages.findLast(({ item }) => item === itemId) ?? pages.at(-1)
    if (!page) return undefined
    const read = parseReadParams({ ...params, path: page.path })
    const result = await withReadFile(path.join(folder, page.file), (handle, stat) => previewOpenFile(handle, stat, read))
    const sourceMissing = await fs.access(nativeAgentCwd(page.path)).then(() => false, () => true)
    return { ...result, path: String(params.path), ...(sourceMissing ? { sourceMissing } : {}) }
  }

  private async save(folder: string, item: string, paths: readonly string[]): Promise<void> {
    const index = await this.index(folder)
    const before = index.length
    for (const requested of paths) {
      try {
        const source = nativeAgentCwd(requested)
        const real = await fs.realpath(source)
        // 链接可能指向别处，只保存扩展名和类型都符合的普通文件。
        if (!/\.html?$/i.test(real) || !(await fs.stat(real)).isFile()) continue
        const bytes = await withReadFile(real, async (handle, stat) => stat.size <= MAX_INLINE_HTML_BYTES ? handle.readFile() : null)
        if (!bytes || bytes.length > MAX_INLINE_HTML_BYTES) continue
        const file = `${createHash('sha256').update(bytes).digest('hex')}.html`
        if (index.some((page) => page.path === requested && page.item === item && page.file === file)) continue
        await fs.mkdir(folder, { recursive: true, mode: 0o700 })
        await this.write(path.join(folder, file), bytes)
        index.push({ path: requested, real, temp: await isTempFile(source), item, file })
      } catch (error) {
        this.log(`reply page save failed: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`)
      }
    }
    if (index.length > before) await this.write(path.join(folder, 'index.json'), JSON.stringify(index))
  }

  private async copy(source: string, target: string): Promise<void> {
    if ((await this.index(source)).length) await fs.cp(source, target, { recursive: true })
  }

  private remove(agent: string, threadId: string): void {
    const folder = this.folder(agent, threadId)
    this.ephemeral.delete(folder)
    void this.run(() => fs.rm(folder, { recursive: true, force: true }))
  }

  private async write(file: string, data: Buffer | string): Promise<void> {
    const tmp = `${file}.${process.pid}.tmp`
    await fs.writeFile(tmp, data, { mode: 0o600 })
    await fs.rename(tmp, file)
  }

  private async index(folder: string): Promise<Page[]> {
    try {
      const value: unknown = JSON.parse(await fs.readFile(path.join(folder, 'index.json'), 'utf8'))
      return Array.isArray(value) ? value.filter(isPage) : []
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async names(dir: string): Promise<string[]> {
    return fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  }

  private run(task: () => Promise<unknown>): Promise<void> {
    const next = this.work.then(task).then(() => undefined, (error: NodeJS.ErrnoException) =>
      this.log(`reply page store failed: ${error.code ?? 'unknown'}`))
    this.work = next
    return next
  }

  private source(value: unknown): ReplyPageSource | null {
    const reply = asRecord(value)
    if (!reply || !isAgentKind(reply.agent) || typeof reply.threadId !== 'string' || !reply.threadId) return null
    return { agent: reply.agent, threadId: reply.threadId, ...(typeof reply.itemId === 'string' ? { itemId: reply.itemId } : {}) }
  }

  private folder(agent: string, threadId: string): string {
    return path.join(this.dir, createHash('sha256').update(JSON.stringify([agent, threadId])).digest('hex').slice(0, 32))
  }
}
