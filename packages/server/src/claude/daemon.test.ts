/** 验证 Claude 会话元数据与禁用的结构化对话经过真实 daemon 的路由。 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROTOCOL_VERSION, encodeFrame, FrameDecoder } from '@qn/protocol'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readToken, resolvePaths } from '../paths'

type Frame = Record<string, unknown>
type Predicate = (frame: Frame) => boolean

const srcDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(srcDir, '..')

class Client {
  readonly socket: net.Socket
  readonly all: Frame[] = []
  private readonly decoder = new FrameDecoder()
  private reqId = 0

  constructor(endpoint: string) {
    this.socket = net.createConnection({ path: endpoint })
    this.socket.on('data', (chunk: Buffer) => {
      let frames: unknown[]
      try {
        frames = this.decoder.push(chunk)
      } catch {
        return
      }
      for (const frame of frames) if (isRecord(frame)) this.all.push(frame)
    })
    this.socket.on('error', () => {})
  }

  send(msg: unknown): void {
    this.socket.write(Buffer.from(encodeFrame(msg)))
  }

  async hello(token: string): Promise<Frame> {
    this.send({
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      token,
      client: { name: 'claude-e2e', version: '0.0.1' },
    })
    return this.wait((f) => f.t === 'welcome' || f.t === 'error')
  }

  async req(method: string, params?: unknown): Promise<Frame> {
    const id = ++this.reqId
    this.send({ t: 'req', id, method, ...(params !== undefined ? { params } : {}) })
    const res = await this.wait((f) => f.t === 'res' && f.id === id)
    if (res.ok !== true) {
      throw new Error(`${method} 失败: ${String((res.error as Frame)?.message ?? 'unknown')}`)
    }
    return (res.result ?? null) as Frame
  }

  async rpc(method: string, params?: unknown): Promise<Frame> {
    const id = 'rpc-' + ++this.reqId
    this.send({ t: 'codex.send', agent: 'claude', msg: { id, method, params } })
    const reply = await this.wait((f) => f.t === 'codex.recv' && f.agent === 'claude' && (f.msg as Frame)?.id === id)
    return reply.msg as Frame
  }

  wait(pred: Predicate, timeoutMs = 8000): Promise<Frame> {
    const existing = this.all.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(poller)
        reject(new Error(`等待帧超时；已有 ${JSON.stringify(this.all.slice(-12))}`))
      }, timeoutMs)
      const poller = setInterval(() => {
        const found = this.all.find(pred)
        if (found) {
          clearInterval(poller)
          clearTimeout(timer)
          resolve(found)
        }
      }, 10)
    })
  }

  close(): void {
    this.socket.destroy()
  }
}

function isRecord(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let root = ''
let stateDir = ''
let bundle = ''
let daemon: ChildProcess | null = null
let token = ''
let endpoint = ''

describe('Claude daemon 的元数据与结构化对话边界', () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-claude-e2e-'))
    stateDir = path.join(root, 'state')
    bundle = path.join(root, 'daemon-test.cjs')
    await build({
      absWorkingDir: serverDir, entryPoints: ['./main.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs',
      define: {
        'import.meta.url': '__qn_import_meta_url',
        __QN_RELEASE_VERSION__: JSON.stringify('0.0.1'), __QN_BUILD_ID__: JSON.stringify('test'), __QN_BUILT_AT__: '0',
      },
      banner: { js: "const __qn_import_meta_url = require('node:url').pathToFileURL(__filename).href;" },
      external: ['@anthropic-ai/claude-agent-sdk-*'],
    })
    daemon = spawn(process.execPath, [bundle, 'daemon', '--state-dir', stateDir], { stdio: 'ignore' })
    const paths = resolvePaths(stateDir)
    endpoint = paths.endpoint
    for (let tries = 0; tries < 100; tries++) {
      if (daemon.exitCode !== null) throw new Error('测试 daemon 提前退出')
      const next = readToken(paths)
      if (next && (process.platform === 'win32' || fs.existsSync(endpoint))) {
        token = next
        break
      }
      await sleep(20)
    }
    expect(token).toBeTruthy()
  })

  afterAll(async () => {
    if (daemon && daemon.exitCode === null) {
      const done = new Promise((resolve) => daemon!.once('exit', resolve))
      daemon.kill()
      await done
    }
    if (root) fs.rmSync(root, { recursive: true, force: true })
  })

  it('终端模式可在目标机归档和恢复，仍禁止删除 Claude 会话', async () => {
    const client = new Client(endpoint)
    const params = { threadId: 'terminal-session' }
    const records = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'archives', 'claude.json'), 'utf8'))
    try {
      await client.hello(token)
      const opened = await client.req('codex.open', { agent: 'claude', claudePath: '/missing/claude', claudeConfigDir: root })
      expect(opened.capabilities).toMatchObject({ chat: false, archive: true })
      await client.req('codex.attach', { agent: 'claude', sinceSeq: opened.lastSeq })
      expect(await client.rpc('thread/archive', params)).toMatchObject({ result: {} })
      expect(records()).toEqual({ [params.threadId]: expect.any(Number) })
      expect(await client.rpc('thread/unarchive', params)).toMatchObject({ result: {} })
      expect(records()).toEqual({})
      expect(client.all).toEqual(expect.arrayContaining(['thread/archived', 'thread/unarchived'].map((method) =>
        expect.objectContaining({ agent: 'claude', msg: { method, params } }))))
      expect(await client.rpc('thread/delete', params)).toMatchObject({ error: { data: 'chat_unavailable' } })
    } finally {
      client.close()
    }
  })

  it('终端启动前即可列出项目和用户技能，只含终端里能调用的', async () => {
    const client = new Client(endpoint)
    const cwd = path.join(root, 'fresh-project')
    const config = path.join(root, 'skills-config')
    const write = (dir: string, name: string, extra = '') => {
      fs.mkdirSync(path.join(dir, name), { recursive: true })
      fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} 说明\n${extra}---\n正文\n`)
    }
    write(path.join(cwd, '.claude', 'skills'), 'deploy')
    write(path.join(cwd, '.claude', 'skills'), 'background', 'user-invocable: false\n')
    write(path.join(config, 'skills'), 'notes')
    try {
      await client.hello(token)
      await client.req('codex.open', { agent: 'claude', claudePath: '/missing/claude', claudeConfigDir: config })
      const listed = await client.rpc('skills/list', { cwds: [cwd], qingcodeTerminal: false })
      expect(listed).toMatchObject({ result: { data: [{ cwd, skills: [
        { name: 'deploy', scope: 'repo', enabled: true }, { name: 'notes', scope: 'user', enabled: true },
      ] }] } })
      if (process.platform === 'win32') {
        // SSH 项目保存的 SFTP 路径也要能列出项目技能。
        const sftp = await client.rpc('skills/list', { cwds: [`/${cwd.replaceAll('\\', '/')}`] })
        expect(sftp).toMatchObject({ result: { data: [{ cwd, skills: [{ name: 'deploy', scope: 'repo' }, { name: 'notes', scope: 'user' }] }] } })
      }
    } finally {
      client.close()
    }
  })

  it('握手返回 chat:false，模型、状态栏额度和拒绝对话均无需启动 Claude', async () => {
    const client = new Client(endpoint)
    try {
      expect((await client.hello(token)).t).toBe('welcome')
      expect(await client.req('codex.open', { agent: 'claude', claudePath: '/missing/claude', claudeConfigDir: root }))
        .toMatchObject({ initialize: null, capabilities: { chat: false, terminalMode: true } })
      expect(await client.req('codex.status', { agent: 'claude' })).toMatchObject({ running: false, activeTurns: 0 })
      expect(await client.rpc('model/list')).toMatchObject({ result: { data: expect.arrayContaining([expect.objectContaining({ id: 'sonnet' })]) } })
      for (const method of ['thread/start', 'thread/read', 'thread/resume', 'thread/name/set', 'thread/fork', 'turn/start', 'turn/interrupt']) {
        expect(await client.rpc(method, { threadId: 'test' })).toMatchObject({
          error: { code: -32021, data: 'chat_unavailable', message: 'Claude 只能在终端中使用。' },
        })
      }
      await expect(client.req('agent.restart', { agent: 'claude' })).rejects.toThrow('Claude 只能在终端中使用')
      await client.req('claude.statusline.publish', {
        directory: root, windows: { five_hour: { used_percentage: 13, resets_at: Math.floor(Date.now() / 1000) + 3600 } },
      })
      expect(await client.rpc('qingcode/claude/quota/read', { mode: 'detail' })).toMatchObject({
        result: { rateLimits: { limitId: 'claude-statusline', primary: { usedPercent: 13 }, secondary: null } },
      })
    } finally {
      client.close()
    }
  })
})
