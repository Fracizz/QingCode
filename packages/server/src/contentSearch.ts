import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { withoutAgentToolGuide, withoutProjectToolGuide, type AgentKind, type ContentHit, type ContentPage } from '@qn/protocol'
import { stripUserAttachmentNotes } from '../../codex-client/src/userText'
import { asRecord, scalarText, type Json } from './agentV2'
import { ArchiveStore } from './archiveStore'
import { isUserPrompt } from './claude/history'
import { unwrapPasted } from './claude/injected'
import { ClaudeSessionBindings } from './claude/sessionBindings'
import { isClaudeSessionId } from './claude/transcriptPath'
import { sameCwd, sessionRoot } from './pi/sessions'
import { piUserText } from './pi/userText'
import { WorkspaceError } from './workspace/registry'

type Source = { file: string; updatedAt: number; agent: AgentKind; archived: boolean; parent?: string }
type Roots = { codexHome?: string; claudeConfigDir?: string; piRoot?: string }
type Job = ContentPage & { controller: AbortController; wake?: () => void; count: number; deadline?: NodeJS.Timeout; scope: string }
const MAX_FILES = 20000
const MAX_HITS = 100
const MAX_LINE = 8 * 1024 * 1024

/** 只读取消息记录，不读取模型上下文中的工具调用、推理和注入的开发者指令。 */
export function searchMessage(agent: AgentKind, row: Json): { role: ContentHit['role']; text: string } | undefined {
  let raw = ''
  let role: ContentHit['role']
  if (agent === 'codex') {
    const event = asRecord(row.payload)
    if (row.type === 'response_item' && event?.type === 'message' && (event.role === 'user' || event.role === 'assistant')) {
      role = event.role
      raw = Array.isArray(event.content) ? event.content.map(asRecord)
        .filter((part) => part?.type === (role === 'user' ? 'input_text' : 'output_text'))
        .map((part) => scalarText(part?.text)).join('\n') : ''
    } else {
      if (row.type !== 'event_msg' || (event?.type !== 'user_message' && event?.type !== 'agent_message')) return
      role = event.type === 'user_message' ? 'user' : 'assistant'
      raw = scalarText(event.message)
    }
  } else {
    if (agent === 'pi' ? row.type !== 'message' : row.type !== 'user' && row.type !== 'assistant') return
    const message = asRecord(row.message)
    if (message?.role !== 'user' && message?.role !== 'assistant') return
    role = message.role
    if (agent === 'claude' && role === 'user' && !isUserPrompt(row)) return
    const content = message.content
    raw = typeof content === 'string' ? content : Array.isArray(content)
      ? content.map(asRecord).filter((block) => block?.type === 'text').map((block) => scalarText(block?.text)).join('\n') : ''
    if (role === 'user') raw = agent === 'pi' ? piUserText(raw).text : unwrapPasted(raw)
  }
  if (role === 'user') {
    if (/^\s*(?:<(?:system-reminder|environment_context|task-notification|local-command-|command-name|teammate-message|subagent_notification|turn_aborted|permissions instructions)\b|# AGENTS\.md instructions for )/i.test(raw)) return
    raw = stripUserAttachmentNotes(withoutAgentToolGuide(withoutProjectToolGuide(raw)))
  }
  const text = raw.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/data:[^\s,]+;base64,[a-z0-9+/=]+/gi, '').trim()
  return text ? { role, text } : undefined
}

export function matchExcerpt(text: string, terms: string[]): string | undefined {
  const folded = text.toLowerCase()
  let first = text.length
  for (const term of terms) {
    const at = folded.indexOf(term)
    if (at < 0) return
    first = Math.min(first, at)
  }
  return text.slice(Math.max(first - 36, 0), first + 128)
}

// 坏行、超大附件和写到一半的尾行只影响本行。限制单次同步解析，给进行中的对话让出事件循环。
async function* records(file: string, job: Job) {
  const stream = createReadStream(file, { encoding: 'utf8', signal: job.controller.signal })
  let buffer = ''
  let skipping = false
  let tick = Date.now()
  try {
    for await (const chunk of stream) {
      const lines = (chunk as string).split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (job.controller.signal.aborted) return
        if (Date.now() - tick >= 8) {
          await yieldLoop()
          tick = Date.now()
        }
        if (!skipping) buffer += lines[i]
        if (buffer.length > MAX_LINE) {
          skipping = true
          job.limited = true
          buffer = ''
        }
        if (i === lines.length - 1) break
        const line = buffer
        buffer = ''
        skipping = false
        if (!line) continue
        let row
        try { row = asRecord(JSON.parse(line)) } catch { continue }
        if (row) yield row
      }
    }
    if (buffer) {
      let row
      try { row = asRecord(JSON.parse(buffer)) } catch { return }
      if (row) yield row
    }
  } finally {
    stream.destroy()
  }
}

async function collect(roots: Roots, job: Job): Promise<Source[]> {
  const files: Source[] = []
  async function visit(agent: AgentKind, dir: string, depth: number, archived = false, parent?: string): Promise<void> {
    if (job.controller.signal.aborted) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (job.controller.signal.aborted) return
      if (files.length >= MAX_FILES) { job.limited = true; return }
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth > 0) await visit(agent, file, depth - 1, archived)
        else if (agent === 'claude' && !parent && isClaudeSessionId(entry.name)) {
          const sub = path.join(file, 'subagents')
          if ((await fs.lstat(sub).catch(() => null))?.isDirectory()) await visit(agent, sub, 0, false, entry.name)
        }
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      if (agent === 'codex' && !entry.name.startsWith('rollout-')) continue
      if (agent === 'claude' && !(parent ? /^agent-[\w-]+\.jsonl$/.test(entry.name) : isClaudeSessionId(entry.name.slice(0, -6)))) continue
      const stat = await fs.lstat(file).catch(() => null)
      if (stat?.isFile()) files.push({ file, updatedAt: stat.mtimeMs, agent, archived, parent })
    }
  }
  const home = roots.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))
  await Promise.all([
    visit('codex', path.join(home, 'sessions'), 3),
    visit('codex', path.join(home, 'archived_sessions'), 3, true),
    visit('claude', path.join(roots.claudeConfigDir ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), 'projects'), 1),
    visit('pi', roots.piRoot ?? sessionRoot(), 1),
  ])
  return files.sort((a, b) => b.updatedAt - a.updatedAt)
}

type History = import('./translation/history').TranslationHistory

async function scan(stateDir: string, roots: Roots, cwds: string[], query: string, job: Job, history?: History) {
  const terms = [...new Set(query.trim().toLowerCase().split(/\s+/))]
  const bindings = new ClaudeSessionBindings(stateDir, roots.claudeConfigDir)
  const archives = { pi: new ArchiveStore(stateDir, 'pi', () => {}), claude: new ArchiveStore(stateDir, 'claude', () => {}) }
  const files = await collect(roots, job)
  const archivedCodex = new Set(files.flatMap(({ file, agent, archived }) => {
    if (!archived || agent !== 'codex') return []
    const id = /-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i.exec(file)?.[1]
    return id ? [id] : []
  }))
  job.total = files.length
  for (const { file, updatedAt, agent, parent, archived } of files) {
    if (job.controller.signal.aborted) return
    let id = ''
    let cwd = ''
    let title = ''
    let child: string | undefined
    const hits: ContentHit[] = []
    const remaining = MAX_HITS - job.count
    // 同一条 Codex 消息可能先后写入两种记录。只配对相邻的同角色同正文，保留单独出现的任一种格式。
    let previous: { event: boolean; role: ContentHit['role']; digest: string } | undefined
    try {
      for await (const row of records(file, job)) {
        if (!id) {
          if (agent === 'codex' && row.type !== 'session_meta') continue
          if (agent === 'pi' && row.type !== 'session') continue
          const meta = agent === 'codex' ? asRecord(row.payload) : row
          if (agent === 'claude' && !meta?.cwd) continue
          const location = scalarText(meta?.cwd)
          if (!location || !path.isAbsolute(location)) break
          cwd = cwds.find((dir) => sameCwd(dir, location)) ?? ''
          if (!cwd) break
          if (agent === 'claude') {
            const native = parent || path.basename(file, '.jsonl')
            id = bindings.listedId(native) ?? ''
            title = bindings.get(id)?.name ?? ''
            if (parent) child = path.basename(file, '.jsonl')
          } else {
            id = scalarText(meta?.id)
            const spawn = asRecord(asRecord(asRecord(meta?.source)?.subagent)?.thread_spawn)
            if (spawn?.parent_thread_id) {
              child = id
              id = scalarText(spawn.parent_thread_id)
            }
          }
          if (!id || id.length > 256) break
        }
        if (row.type === 'custom-title' || row.type === 'session_info') title = scalarText(row.customTitle ?? row.name).slice(0, 100) || title
        if (previous && (row.type === 'turn_context' || (row.type === 'event_msg' &&
          ['task_started', 'task_complete', 'turn_aborted'].includes(scalarText(asRecord(row.payload)?.type))))) {
          previous = undefined
        }
        const message = searchMessage(agent, row)
        if (!message) continue
        if (!title && message.role === 'user') title = message.text.slice(0, 90).split('\n')[0]!
        const original = message.role === 'user' && !child ? history?.search(agent, id, message.text) : undefined
        const snippet = (original && matchExcerpt(original, terms)) || matchExcerpt(message.text, terms)
        if (!snippet) { previous = undefined; continue }
        if (agent === 'codex') {
          // 相同片段不代表整条正文相同。只保留一份摘要，避免长回复常驻内存。
          const digest = createHash('sha256').update(message.text).digest('hex')
          const event = row.type === 'event_msg'
          if (previous && previous.event !== event && previous.role === message.role && previous.digest === digest) {
            previous = undefined
            continue
          }
          previous = { event, role: message.role, digest }
        }
        // 保留最近的命中，避免百条上限截断后把较早的重复消息定位到最近一条。
        if (hits.length === remaining) { hits.shift(); job.limited = true }
        hits.push({ agent, cwd, threadId: id, title, updatedAt, role: message.role, snippet, occurrence: 0, child,
          archived: archived || (agent === 'codex' ? archivedCodex.has(id) : archives[agent].has(id)) })
      }
    } catch {
      if (job.controller.signal.aborted) return
      job.limited = true
    }
    job.scanned++
    const seen = new Map<string, number>()
    for (let index = hits.length - 1; index >= 0; index--) {
      const hit = hits[index]!
      const key = hit.role + hit.snippet
      hit.occurrence = seen.get(key) ?? 0
      hit.title = title || id
      seen.set(key, hit.occurrence + 1)
    }
    job.hits.push(...hits)
    job.count += hits.length
    if (hits.length) job.wake?.()
    if (job.count >= MAX_HITS) { job.limited = true; break }
  }
}

/** 客户端按页取增量，避免跨设备广播搜索词或片段。关闭连接和取消立即中断文件流。 */
export class ContentSearch {
  private readonly jobs = new Map<string, Job>()
  constructor(private readonly stateDir: string, private history?: History) {}

  close(client: number) {
    for (const key of this.jobs.keys()) if (key.startsWith(client + ':')) this.stop(key)
  }

  private stop(key: string) {
    const job = this.jobs.get(key)
    if (!job) return
    this.jobs.delete(key)
    job.controller.abort()
    clearTimeout(job.deadline)
    job.done = true
    job.wake?.()
  }

  async request(client: number, params: Json, cancel: boolean, roots: Roots = {}): Promise<ContentPage | {}> {
    if (typeof params.searchId !== 'string' || !/^[\w-]{1,80}$/.test(params.searchId)) throw new WorkspaceError('params', 'Invalid search ID')
    const key = client + ':' + params.searchId
    if (cancel) { this.stop(key); return {} }
    const { cwds, query } = params
    if (!Array.isArray(cwds) || !cwds.length || cwds.length > 1000 ||
        !cwds.every((cwd): cwd is string => typeof cwd === 'string' && path.isAbsolute(cwd) && !cwd.includes('\0')) ||
        typeof query !== 'string' || !query.trim() || query.length > 256) throw new WorkspaceError('params', 'Invalid search')
    const scope = JSON.stringify([cwds, query, roots])
    if (!params.next) {
      this.stop(key)
      if (this.jobs.size >= 8 || [...this.jobs.values()].filter((job) => !job.done).length >= 3) {
        throw new WorkspaceError('conflict', 'Search busy')
      }
      const job: Job = { controller: new AbortController(), hits: [], scanned: 0, total: 0, done: false, scope, count: 0 }
      this.jobs.set(key, job)
      const timer = setTimeout(() => { job.limited = true; job.controller.abort() }, 20000)
      void scan(this.stateDir, roots, cwds, query, job, this.history).catch(() => { job.limited = true }).finally(() => {
        clearTimeout(timer)
        job.done = true
        job.wake?.()
      })
      job.deadline = setTimeout(() => this.stop(key), 30000).unref()
    }
    const job = this.jobs.get(key)
    if (!job || scope !== job.scope || job.wake) throw new WorkspaceError('params', 'Search expired')
    if (!job.done && !job.hits.length) await new Promise<void>((resolve) => {
      const timer = setTimeout(() => job.wake?.(), 350)
      job.wake = () => { clearTimeout(timer); job.wake = undefined; resolve() }
    })
    const { scanned, total, done, limited } = job
    if (done && this.jobs.get(key) === job) this.stop(key)
    return { hits: job.hits.splice(0), scanned, total, done, limited }
  }
}
