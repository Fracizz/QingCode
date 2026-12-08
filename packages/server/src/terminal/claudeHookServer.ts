// 接收 Claude HTTP Hook 的本机回环服务：daemon 内一份，按需启动，每个 Claude 终端领取一个随机令牌。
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
  claudeHookSettings,
  isClaudeHookEvent,
  parseClaudeHookBody,
  type ClaudeHookEvent,
} from './claudeHookStatus'

/** 一个终端的 Hook 登记：追加到 Claude 启动参数与 PTY 环境，CLI 退出后释放。 */
export interface ClaudeHookLease {
  args: string[]
  env: Record<string, string>
  release(): void
}

export interface ClaudeHookChannel {
  /** 服务不可用时返回 null，终端照常启动，状态退回标题与输出推断。 */
  lease(onEvent: (event: ClaudeHookEvent) => void): Promise<ClaudeHookLease | null>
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
  private server: http.Server | null = null
  private starting: Promise<string | null> | null = null
  private settingsFile: string | null = null
  private closed = false

  constructor(private readonly options: { dir?: string; env?: NodeJS.ProcessEnv } = {}) {}

  async lease(onEvent: (event: ClaudeHookEvent) => void): Promise<ClaudeHookLease | null> {
    const file = await this.ensure()
    if (!file || this.closed) return null
    const token = randomBytes(24).toString('hex')
    this.handlers.set(token, onEvent)
    return {
      args: ['--settings', file],
      env: { [CLAUDE_HOOK_TOKEN_ENV]: token, ...withLoopbackNoProxy(this.options.env ?? process.env) },
      release: () => {
        this.handlers.delete(token)
      },
    }
  }

  close(): void {
    this.closed = true
    this.handlers.clear()
    this.server?.close()
    this.server = null
    if (this.settingsFile) fs.rmSync(this.settingsFile, { force: true })
    this.settingsFile = null
  }

  /** 启动服务并写好设置文件；失败时下次领取再试。 */
  private ensure(): Promise<string | null> {
    if (this.settingsFile) return Promise.resolve(this.settingsFile)
    this.starting ??= this.start().then((file) => {
      this.starting = null
      return file
    })
    return this.starting
  }

  private async start(): Promise<string | null> {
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
      return null
    }
    server.unref()
    const address = server.address()
    if (!address || typeof address === 'string' || this.closed) {
      server.close()
      return null
    }
    const dir = this.options.dir ?? path.join(os.tmpdir(), 'qingcode-claude-hooks')
    const file = path.join(dir, `hooks-${process.pid}-${address.port}.json`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, JSON.stringify(claudeHookSettings(address.port)), { mode: 0o600 })
    } catch {
      server.close()
      return null
    }
    this.server = server
    this.settingsFile = file
    return file
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const name = PATH_RE.exec(req.url ?? '')?.[1]
    const header = req.headers[CLAUDE_HOOK_HEADER]
    const handler = typeof header === 'string' ? this.handlers.get(header) : undefined
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      // 超出上限后只保留开头，其余读完丢弃，让 Claude 正常收到响应。
      if (size < MAX_PARSE_BYTES) chunks.push(chunk)
      size += chunk.byteLength
    })
    req.on('end', () => {
      res.writeHead(200).end()
      if (req.method !== 'POST' || !handler || !name || !isClaudeHookEvent(name)) return
      const complete = size <= MAX_PARSE_BYTES
      const raw = Buffer.concat(chunks)
      const body = (complete ? raw : raw.subarray(0, HEAD_BYTES)).toString('utf8')
      handler(parseClaudeHookBody(name, body, complete))
    })
    req.on('error', () => res.destroy())
  }
}
