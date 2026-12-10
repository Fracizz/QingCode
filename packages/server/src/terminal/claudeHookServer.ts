// 接收 Claude HTTP Hook 与 pi 会话上报扩展的本机回环服务：daemon 内一份，按需启动，每个终端领取一个随机令牌。
// Claude 经官方 `--settings <文件>` 读取 Hook 设置（只作用于本次启动，不改用户配置），
// 令牌经 PTY 环境变量交给 Claude 填进请求头，设置文件里只有端口和事件名。
// 响应永远是空的 200：不做审批决定、不影响 CLI 行为；令牌不符的请求直接丢弃。
// 日志约束：请求体含提示词与工具参数，本文件不输出任何日志。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  CLAUDE_HOOK_HEADER,
  CLAUDE_HOOK_TOKEN_ENV,
  claudeHookPlan,
  claudeHookSettings,
  isClaudeHookEvent,
  parseClaudeHookBody,
  type ClaudeHookEvent,
} from './claudeHookStatus'
import { planSessionStartHook, type SessionStartFiles, type SessionStartRuntime } from './claudeSessionStartHook'
import { PI_SESSION_PATH, parsePiSessionBody, piSessionExtensionSource, type PiSessionEvent } from './piSessionExtension'

/** 一个终端的 Hook 登记：追加到 Claude 启动参数与 PTY 环境，CLI 退出后释放。 */
export interface ClaudeHookLease {
  args: string[]
  env: Record<string, string>
  /** 本次登记含 SessionStart：CLI 里换会话后新 id 立即上报，预热续接据此确认 */
  sessionStart?: boolean
  release(): void
}

export interface ClaudeHookChannel {
  /**
   * 服务不可用时返回 null，终端照常启动，状态退回标题与输出推断。
   * version 是本次启动的 CLI 版本，用来只登记它认得的事件；未知时维持原有事件。
   */
  lease(onEvent: (event: ClaudeHookEvent) => void, options?: { version?: string }): Promise<ClaudeHookLease | null>
  /** pi 终端：经 `--extension` 加载会话上报扩展；服务不可用时返回 null，终端照常启动。 */
  leasePi?(onSession: (event: PiSessionEvent) => void): Promise<ClaudeHookLease | null>
  close(): void
}

/** 完整解析的请求体上限；更大的（如读取大文件后的 PostToolUse）只看开头的公共字段。 */
const MAX_PARSE_BYTES = 1024 * 1024
const HEAD_BYTES = 64 * 1024
const PATH_RE = /^\/claude\/([A-Za-z]+)$/

const LOOPBACK = ['127.0.0.1', 'localhost', '::1']

/** 本机回环请求不经代理：用户的代理可能在别的机器上，回环地址在那里指向代理自己。 */
export function withLoopbackNoProxy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const next: Record<string, string> = {}
  // Windows 的环境变量不分大小写，只改已有的那个写法，避免同名变量重复。
  const keys = platform === 'win32'
    ? [Object.keys(env).find((key) => key.toUpperCase() === 'NO_PROXY') ?? 'NO_PROXY']
    : ['NO_PROXY', 'no_proxy']
  for (const key of keys) {
    const items = (env[key] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
    if (items.includes('*')) continue
    const missing = LOOPBACK.filter((host) => !items.includes(host))
    if (missing.length) next[key] = [...items, ...missing].join(',')
  }
  return next
}

export class ClaudeHookServer implements ClaudeHookChannel {
  private readonly handlers = new Map<string, (event: ClaudeHookEvent) => void>()
  private readonly piHandlers = new Map<string, (event: PiSessionEvent) => void>()
  /** pi 会话上报扩展；写入失败时为 null，pi 终端不跟随会话切换 */
  private piExtension: string | null = null
  private server: http.Server | null = null
  private starting: Promise<boolean> | null = null
  private port = 0
  /** 按登记内容区分的设置文件：同一份内容只写一次 */
  private readonly settingsFiles = new Map<string, string>()
  /** SessionStart 转发脚本；写入失败或无法安全构造时为 null，不登记 SessionStart */
  private sessionStart: SessionStartFiles | null = null
  private readonly extraFiles: string[] = []
  private closed = false

  constructor(private readonly options: { dir?: string; env?: NodeJS.ProcessEnv; runtime?: SessionStartRuntime } = {}) {}

  async lease(onEvent: (event: ClaudeHookEvent) => void, options: { version?: string } = {}): Promise<ClaudeHookLease | null> {
    if (!(await this.ensure()) || this.closed) return null
    const file = this.settingsFor(options.version)
    if (!file) return null
    const token = randomBytes(24).toString('hex')
    this.handlers.set(token, onEvent)
    const sessionStart = claudeHookPlan(options.version, this.sessionStart !== null).sessionStart
    return {
      args: ['--settings', file],
      ...(sessionStart ? { sessionStart: true } : {}),
      env: { [CLAUDE_HOOK_TOKEN_ENV]: token, ...withLoopbackNoProxy(this.options.env ?? process.env) },
      release: () => {
        this.handlers.delete(token)
      },
    }
  }

  async leasePi(onSession: (event: PiSessionEvent) => void): Promise<ClaudeHookLease | null> {
    if (!(await this.ensure()) || this.closed || !this.piExtension) return null
    const token = randomBytes(24).toString('hex')
    this.piHandlers.set(token, onSession)
    return {
      args: ['--extension', this.piExtension],
      env: { [CLAUDE_HOOK_TOKEN_ENV]: token, ...withLoopbackNoProxy(this.options.env ?? process.env) },
      release: () => {
        this.piHandlers.delete(token)
      },
    }
  }

  close(): void {
    this.closed = true
    this.handlers.clear()
    this.piHandlers.clear()
    this.server?.close()
    this.server = null
    for (const file of [...this.settingsFiles.values(), ...this.extraFiles]) fs.rmSync(file, { force: true })
    this.settingsFiles.clear()
    this.extraFiles.length = 0
    fs.rmSync(this.runtimeDir, { recursive: true, force: true })
    this.sessionStart = null
    this.piExtension = null
  }

  private get dir(): string {
    return this.options.dir ?? path.join(os.tmpdir(), 'qingcode-claude-hooks')
  }

  /** 本进程的脚本与扩展目录，关闭时整体删除 */
  private get runtimeDir(): string {
    return path.join(this.dir, `pid-${process.pid}`)
  }

  /** 启动服务；失败时下次领取再试。 */
  private ensure(): Promise<boolean> {
    if (this.server) return Promise.resolve(true)
    this.starting ??= this.start().then((ok) => {
      this.starting = null
      return ok
    })
    return this.starting
  }

  private async start(): Promise<boolean> {
    const server = http.createServer((req, res) => this.handle(req, res))
    // Hook 是短请求；不让空闲连接拖住 daemon 退出。
    server.keepAliveTimeout = 5_000
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch {
      return false
    }
    server.unref()
    const address = server.address()
    if (!address || typeof address === 'string' || this.closed) {
      server.close()
      return false
    }
    this.server = server
    this.port = address.port
    this.sessionStart = this.writeSessionStart()
    this.piExtension = this.writePiExtension()
    return true
  }

  private writePiExtension(): string | null {
    const file = path.join(this.runtimeDir, `pi-session-${this.port}.mjs`)
    try {
      fs.mkdirSync(this.runtimeDir, { recursive: true })
      fs.writeFileSync(file, piSessionExtensionSource(this.port), { mode: 0o600 })
      return file
    } catch {
      return null
    }
  }

  /** 写 SessionStart 转发脚本；失败只是少了 SessionStart，其余 Hook 照常。 */
  private writeSessionStart(): SessionStartFiles | null {
    const runtime = this.options.runtime ?? {
      platform: process.platform,
      execPath: process.execPath,
      electronAsNode: process.env.ELECTRON_RUN_AS_NODE === '1',
      env: process.env,
    }
    const plan = planSessionStartHook(this.runtimeDir, this.port, runtime)
    if (!plan) return null
    try {
      fs.mkdirSync(path.dirname(plan.script.file), { recursive: true })
      for (const item of [plan.script, plan.launcher]) {
        if (!item) continue
        fs.writeFileSync(item.file, item.content, { mode: 0o700 })
        this.extraFiles.push(item.file)
      }
      return plan
    } catch {
      return null
    }
  }

  /** 取（必要时写）这个版本对应的设置文件。 */
  private settingsFor(version: string | undefined): string | null {
    const plan = claudeHookPlan(version, this.sessionStart !== null)
    const key = `${plan.events.join(',')}|${plan.sessionStart ? 's' : ''}`
    const cached = this.settingsFiles.get(key)
    if (cached) return cached
    const file = path.join(this.dir, `hooks-${process.pid}-${this.port}-${this.settingsFiles.size}.json`)
    const settings = claudeHookSettings(this.port, {
      events: plan.events,
      ...(plan.sessionStart && this.sessionStart ? { sessionStart: this.sessionStart.hook } : {}),
    })
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.writeFileSync(file, JSON.stringify(settings), { mode: 0o600 })
    } catch {
      return null
    }
    this.settingsFiles.set(key, file)
    return file
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const name = PATH_RE.exec(req.url ?? '')?.[1]
    const header = req.headers[CLAUDE_HOOK_HEADER]
    const handler = typeof header === 'string' ? this.handlers.get(header) : undefined
    const piHandler = typeof header === 'string' && req.url === PI_SESSION_PATH ? this.piHandlers.get(header) : undefined
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      // 超出上限后只保留开头，其余读完丢弃，让 Claude 正常收到响应。
      if (size < MAX_PARSE_BYTES) chunks.push(chunk)
      size += chunk.byteLength
    })
    req.on('end', () => {
      res.writeHead(200).end()
      if (req.method !== 'POST') return
      if (piHandler) {
        if (size <= MAX_PARSE_BYTES) piHandler(parsePiSessionBody(Buffer.concat(chunks).toString('utf8')))
        return
      }
      if (!handler || !name || !isClaudeHookEvent(name)) return
      const complete = size <= MAX_PARSE_BYTES
      const raw = Buffer.concat(chunks)
      const body = (complete ? raw : raw.subarray(0, HEAD_BYTES)).toString('utf8')
      handler(parseClaudeHookBody(name, body, complete))
    })
    req.on('error', () => res.destroy())
  }
}
