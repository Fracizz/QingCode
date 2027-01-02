/**
 * daemon 层端到端：注入假 query 工厂，验证两个 agent 的 req 路由、seq/回放隔离、
 * codex.recv 的 agent 标签、status 与非法 agent 的处理。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ASYNC_QUESTION_REPLY_END, ASYNC_QUESTION_REPLY_START } from '../../../protocol/src/asyncQuestions'
import { asyncQuestionId, PROTOCOL_VERSION, encodeFrame, FrameDecoder } from '@qn/protocol'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readToken, resolvePaths } from '../paths'

type Frame = Record<string, unknown>
type Predicate = (frame: Frame) => boolean

const srcDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(srcDir, '..')
const fakeCodex = path.resolve(srcDir, '../../test/fake-codex.mjs')

/** 自定义 daemon 入口：假 query 工厂，避免拉起真实 claude。 */
const TEST_ENTRY = `
import fs from 'node:fs'
import path from 'node:path'
import { runDaemon } from './daemon'
import { createClaudeHost } from './claude/bridge'
import { publishClaudeStatusLine } from './claude/statusLineCli'

class FakeQuery {
  constructor(private readonly marker?: string, private readonly background = false, private readonly wakeup = false) {}
  private stop = () => {}
  private stopBackground = () => {}
  async *[Symbol.asyncIterator]() {
    if (this.marker) {
      await new Promise<void>((resolve) => { this.stop = resolve })
      return
    }
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } } }
    yield { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '你好' }] } }
    if (this.wakeup) {
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'ScheduleWakeup', input: { delaySeconds: 2400 } }] } }
      yield { type: 'user', tool_use_result: { scheduledFor: Date.now() + 2400_000 },
        message: { content: [{ type: 'tool_result', tool_use_id: 'u', content: 'ok' }] } }
    }
    if (this.background) {
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [
        { task_id: 'build', task_type: 'local_bash', description: '构建' },
      ] }
    }
    yield { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, result: '你好' }
    if (this.wakeup) await new Promise<void>((resolve) => { this.stop = resolve })
    if (this.background) {
      await new Promise<void>((resolve) => { this.stopBackground = resolve })
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] }
    }
  }
  async interrupt() {}
  async stopTask() { this.stopBackground() }
  close() {
    this.stop()
    this.stopBackground()
  }
  async return() {
    if (this.marker) fs.writeFileSync(this.marker, 'closed')
  }
}

const deps = {
  query: ({ options }) => new FakeQuery(
    options.cwd?.endsWith('restart-claude') ? path.join(options.cwd, 'query-closed') : undefined,
    options.cwd?.endsWith('background-claude'),
    options.cwd?.endsWith('wakeup-claude'),
  ),
  listSessions: async () => [],
  getSessionMessages: async () => [],
}
const args = process.argv.slice(2)
const at = args.indexOf('--state-dir')
const stateDir = at >= 0 ? args[at + 1] : undefined
const task = args[0] === 'claude-statusline' ? publishClaudeStatusLine(stateDir) : runDaemon({
  stateDir,
  version: '0.0.1',
  createClaudeHost: (hub) => {
    const host = createClaudeHost(hub, {
      deps,
      resolve: () => ({ path: 'C:/fake/claude.exe', version: '2.1.331' }),
    })
    const open = host.open.bind(host)
    host.open = (options) => {
      fs.appendFileSync(path.join(stateDir, 'claude-opens.jsonl'), JSON.stringify(options) + '\\n')
      return open(options)
    }
    return host
  },
})
task.catch((err) => {
  process.stderr.write(String(err) + '\\n')
  process.exit(1)
})
`

class Client {
  readonly socket: net.Socket
  readonly all: Frame[] = []
  private readonly decoder = new FrameDecoder()
  private reqId = 0
  private stderr = ''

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

  wait(pred: Predicate, timeoutMs = 8000): Promise<Frame> {
    const existing = this.all.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(poller)
        reject(new Error(`等待帧超时；已有 ${JSON.stringify(this.all.slice(-12))}; stderr=${this.stderr}`))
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
let codexPath = ''
let daemonStderr = ''

describe('daemon 的 agent 分发与协议扩展', () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-claude-e2e-'))
    stateDir = path.join(root, 'state')
    bundle = path.join(root, 'daemon-test.cjs')
    fs.mkdirSync(stateDir, { recursive: true })
    await build({
      stdin: {
        contents: TEST_ENTRY,
        resolveDir: serverDir,
        loader: 'ts',
        sourcefile: 'daemon-claude-test.ts',
      },
      outfile: bundle,
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      define: { 'import.meta.url': '__qn_import_meta_url' },
      banner: {
        js: "const __qn_import_meta_url = require('node:url').pathToFileURL(__filename).href;",
      },
      logLevel: 'silent',
    })
    const paths = resolvePaths(stateDir)
    endpoint = paths.endpoint
    codexPath = JSON.stringify([process.execPath, fakeCodex, path.join(root, 'codex.log')])
    daemon = spawn(process.execPath, [bundle, 'daemon', '--state-dir', stateDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    daemon.stderr?.on('data', (chunk: Buffer) => {
      daemonStderr += chunk.toString('utf8')
    })
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const found = readToken(paths)
      if (found) {
        token = found
        break
      }
      await sleep(50)
    }
    if (!token) throw new Error(`daemon 未就绪: ${daemonStderr}`)
  }, 60_000)

  afterAll(async () => {
    const client = new Client(endpoint)
    const welcome = await client.hello(token).catch(() => null)
    if (welcome?.t === 'welcome') await client.req('server.shutdown').catch(() => null)
    client.close()
    await sleep(200)
    if (daemon && !daemon.killed) daemon.kill()
    await sleep(100)
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  it('hello / 两个 agent 各自 open+attach，status 互不干扰', async () => {
    const client = new Client(endpoint)
    expect((await client.hello(token)).t).toBe('welcome')
    expect(await client.req('ping')).toMatchObject({ protocol: PROTOCOL_VERSION })

    expect(await client.req('codex.probe', { codexPath: process.execPath })).toEqual({ available: true })
    expect(await client.req('codex.probe', { codexPath: path.join(root, 'missing-codex') })).toEqual({ available: false })
    expect(await client.req('codex.status')).toMatchObject({ running: false })
    const codex = await client.req('codex.open', { agent: 'codex', codexPath })
    expect(codex.codexVersion).toBe('0.172.0')
    expect(codex.agentVersion).toBe('0.172.0')
    expect(codex.capabilities).toMatchObject({ ephemeralFork: true })
    expect(codex.initialize).toMatchObject({ userAgent: 'fake-codex/0.172.0' })
    expect(await client.req('codex.attach', { sinceSeq: 0 })).toMatchObject({ truncated: false, accessModes: true })

    const claude = await client.req('codex.open', { agent: 'claude', claudeSdk: true })
    expect(claude.lastSeq).toBe(0)
    expect(claude.agentVersion).toBe('2.1.331')
    expect(claude.capabilities).toMatchObject({ chat: true, sdkChat: true, ephemeralFork: true })
    expect(claude.codexVersion).toBeUndefined()
    expect(claude.initialize).toEqual({ userAgent: 'claude-bridge/2.1.331' })
    expect(await client.req('codex.attach', { agent: 'claude', sinceSeq: 0 })).toMatchObject({
      lastSeq: 0,
      truncated: false,
      accessModes: true,
    })
    expect(await client.req('codex.status', { agent: 'claude' })).toMatchObject({ running: true })
    expect(await client.req('codex.status')).toMatchObject({ running: true })
    client.close()
  }, 30_000)

  it('其他连接和切回终端模式的客户端不能借用已经打开的 SDK', async () => {
    const client = new Client(endpoint)
    try {
      await client.hello(token)
      const start = async (id: string) => {
        client.send({ t: 'codex.send', agent: 'claude', msg: { id, method: 'thread/start', params: { cwd: root } } })
        return client.wait((frame) => frame.t === 'codex.recv' && (frame.msg as Frame)?.id === id)
      }
      const rejected = { msg: { error: { data: 'chat_unavailable' } } }
      expect(await start('before')).toMatchObject(rejected)
      await client.req('codex.open', { agent: 'claude', claudeSdk: true })
      expect(await start('sdk')).toMatchObject({ msg: { result: { thread: { id: expect.any(String) } } } })
      const metadata = await client.req('codex.open', { agent: 'claude' })
      expect(metadata).toMatchObject({ initialize: null, capabilities: { chat: false } })
      expect(await start('after')).toMatchObject(rejected)
    } finally {
      client.close()
    }
  })

  it('只有切换过模式的客户端会让目标离开 SDK，其他电脑的只读访问不会', async () => {
    const owner = new Client(endpoint)
    const visitor = new Client(endpoint)
    const lastOpen = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'claude-opens.jsonl'), 'utf8').trim().split('\n').at(-1)!)
    try {
      await owner.hello(token)
      await visitor.hello(token)
      await owner.req('codex.open', { agent: 'claude', claudeSdk: true })
      expect(lastOpen()).toMatchObject({ metadataOnly: false, keepSdkMode: false })
      await visitor.req('codex.open', { agent: 'claude' })
      expect(lastOpen()).toMatchObject({ metadataOnly: true, keepSdkMode: true })
      // 断线期间切换过模式的客户端重连后会明确声明。
      await visitor.req('codex.open', { agent: 'claude', claudeSdk: false })
      expect(lastOpen()).toMatchObject({ metadataOnly: true, keepSdkMode: false })
      await owner.req('codex.open', { agent: 'claude' })
      expect(lastOpen()).toMatchObject({ metadataOnly: true, keepSdkMode: false })
    } finally {
      owner.close()
      visitor.close()
    }
  })

  // 后面的 Codex 用例会保留一个运行中的假轮次，此处先独立验证 daemon 的空闲判断。
  it('等待唤醒时切断客户端再接入，自动升级要等到用户停止该计划', async () => {
    const client = new Client(endpoint)
    const observe = { agent: 'claude', sinceSeq: Number.MAX_SAFE_INTEGER }
    let threadId: unknown
    try {
      await client.hello(token)
      await client.req('codex.open', { agent: 'claude', claudeSdk: true })
      await client.req('codex.attach', observe)
      const cwd = path.join(root, 'wakeup-claude')
      fs.mkdirSync(cwd, { recursive: true })
      client.send({ t: 'codex.send', agent: 'claude', msg: { id: 'wake', method: 'thread/start', params: { cwd } } })
      const created = await client.wait((f) => (f.msg as Frame)?.id === 'wake')
      threadId = (((created.msg as Frame).result as Frame).thread as Frame).id
      client.send({ t: 'codex.send', agent: 'claude', msg: { id: 'schedule', method: 'turn/start',
        params: { threadId, input: [{ type: 'text', text: '40 分钟后提醒' }] } } })
      await client.wait((f) => f.agent === 'claude' && (f.msg as Frame)?.method === 'turn/completed')
    } finally {
      client.close()
    }
    const observer = new Client(endpoint)
    try {
      await observer.hello(token)
      await observer.req('codex.open', { agent: 'claude', claudeSdk: true })
      await observer.req('codex.attach', observe)
      const replay = await observer.req('codex.replay', observe)
      const tasks = ((replay.backgroundTaskSnapshot as Frame).params as Frame).threads as Frame[]
      const wakeup = tasks.find((t) => t.threadId === threadId)?.wakeup as Frame
      expect(wakeup).toMatchObject({ count: 1, id: expect.stringMatching(/^wake-/) })
      expect(await observer.req('codex.status', { agent: 'claude' })).toMatchObject({ activeTurns: 0 })
      await expect(observer.req('server.shutdown', { whenIdle: true })).rejects.toThrow('进行中的对话')
      const ready = observer.req('server.awaitIdle')
      observer.send({ t: 'codex.send', agent: 'claude', msg: { id: 'stop-wakeup', method: 'qingcode/backgroundTasks/stop',
        params: { threadId, taskId: wakeup.id } } })
      expect(await ready).toEqual({})
      expect(await observer.req('codex.replay', observe)).toMatchObject({ backgroundTaskSnapshot: { params: { threads: [] } } })
    } finally {
      observer.close()
    }
  }, 15_000)

  it('codex.send 按 agent 分发，响应带/不带 agent 标签，seq 与回放按 agent 隔离', async () => {
    const client = new Client(endpoint)
    expect((await client.hello(token)).t).toBe('welcome')
    const opened = await client.req('codex.open', { agent: 'claude', claudeSdk: true })
    // 广播只发给对该 agent 调用过 attach 的客户端。
    await client.req('codex.attach', { agent: 'claude', sinceSeq: 999999 })
    await client.req('codex.attach', { sinceSeq: 999999 })

    client.send({
      t: 'codex.send',
      agent: 'claude',
      msg: { id: 'c-start', method: 'thread/start', params: { cwd: root } },
    })
    const claudeThread = await client.wait(
      (f) => f.t === 'codex.recv' && (f.msg as Frame)?.id === 'c-start',
    )
    expect(claudeThread.agent).toBe('claude')
    expect(claudeThread.seq).toBeNull()
    const threadId = (((claudeThread.msg as Frame).result as Frame).thread as Frame).id as string
    expect(threadId).toBeTypeOf('string')

    client.send({
      t: 'codex.send',
      msg: { id: 'c-codex', method: 'thread/start', params: { cwd: root } },
    })
    const codexResponse = await client.wait(
      (f) => f.t === 'codex.recv' && (f.msg as Frame)?.id === 'c-codex',
    )
    expect(codexResponse.agent).toBeUndefined()
    expect(codexResponse.seq).toBeNull()

    client.send({
      t: 'codex.send',
      agent: 'claude',
      msg: {
        id: 'c-turn',
        method: 'turn/start',
        params: { threadId, input: [{ type: 'text', text: 'hi' }] },
      },
    })
    await client.wait((f) => f.t === 'codex.recv' && (f.msg as Frame)?.id === 'c-turn')
    await client.wait(
      (f) =>
        f.t === 'codex.recv' &&
        f.agent === 'claude' &&
        (f.msg as Frame)?.method === 'turn/completed',
    )
    // 额度通知紧随 turn/completed，可能在下一个数据帧才到达客户端。
    await client.wait((f) => f.t === 'codex.recv' && f.agent === 'claude' &&
      (f.msg as Frame)?.method === 'thread/tokenUsage/updated')
    const claudeNotes = client.all.filter((f) => f.t === 'codex.recv' && f.agent === 'claude' && typeof f.seq === 'number')
    expect(claudeNotes.map((f) => (f.msg as Frame).method)).toEqual(
      expect.arrayContaining(['turn/started', 'item/agentMessage/delta', 'turn/completed']),
    )
    const claudeSeqs = claudeNotes.map((f) => f.seq as number)
    expect(claudeSeqs[0]).toBe(Number(opened.lastSeq) + 1)
    expect(claudeSeqs.every((seq, index) => index === 0 || seq > (claudeSeqs[index - 1] as number))).toBe(true)
    // 假 codex 的 tick 广播没有 agent 字段（缺省 codex）。
    const codexNotes = client.all.filter((f) => f.t === 'codex.recv' && f.agent === undefined && typeof f.seq === 'number')
    expect(codexNotes.length).toBeGreaterThan(0)

    const claudeAttach = await client.req('codex.attach', { agent: 'claude', sinceSeq: 0 })
    expect(claudeAttach.lastSeq).toBe(claudeSeqs.at(-1))
    const codexAttach = await client.req('codex.attach', { sinceSeq: 0 })
    expect(codexAttach.lastSeq).toBeGreaterThan(0)
    client.close()
  }, 30_000)

  it('异步提问在 Codex 受理回答后不再待处理，也可直接关闭，两种结果都推送给其他客户端', async () => {
    const client = new Client(endpoint)
    const observer = new Client(endpoint)
    await client.hello(token)
    await observer.hello(token)
    await client.req('codex.open', { codexPath })
    const threadId = 'question-thread'
    let id = 0
    const send = async (method: string, params: Frame) => {
      const msg = { id: `question-${++id}`, method, params }
      client.send({ t: 'codex.send', msg })
      await client.wait((f) => f.t === 'codex.recv' && (f.msg as Frame)?.id === msg.id)
    }
    const ask = (item: string) => send('fake/item', { threadId, item: { type: 'agentMessage', id: item, questions: [{ title: '范围？' }] } })
    const listed = async () => {
      const { threads, dismissed } = await client.req('thread.attention.list') as { threads: Frame[]; dismissed: Frame[] }
      return { questions: threads.find((entry) => entry.threadId === threadId)?.questions, dismissed }
    }
    await ask('answered')
    expect(await listed()).toEqual({ questions: 1, dismissed: [] })
    const answer = JSON.stringify([{ questionItemId: asyncQuestionId('answered', 0), question: '范围？', answer: '电脑' }])
    await send('turn/steer', { threadId, expectedTurnId: 'turn', input: [
      { type: 'text', text: `${ASYNC_QUESTION_REPLY_START}\n${answer}\n${ASYNC_QUESTION_REPLY_END}` },
    ] })
    expect(await listed()).toEqual({ questions: undefined, dismissed: [] })
    await ask('closed')
    const questionIds = [asyncQuestionId('closed', 0)]
    await client.req('thread.attention.dismiss', { threadId, questionIds })
    expect(await listed()).toEqual({ questions: undefined, dismissed: [{ agent: 'codex', threadId, dismissed: questionIds }] })
    await observer.wait((f) => f.name === 'thread.attention.changed' &&
      JSON.stringify((f.payload as Frame).dismissed) === JSON.stringify(questionIds))
    await expect(client.req('thread.attention.dismiss', { threadId, questionIds: [] })).rejects.toThrow('questionIds')
    client.close()
    observer.close()
  }, 30_000)

  it('新的观察端跳过历史时仍能同步前台轮次结束后的后台任务', async () => {
    const client = new Client(endpoint)
    const observer = new Client(endpoint)
    const untilCurrent = { agent: 'claude', sinceSeq: Number.MAX_SAFE_INTEGER }
    const send = (id: string, method: string, params: Frame) =>
      client.send({ t: 'codex.send', agent: 'claude', msg: { id, method, params } })
    try {
      await Promise.all([client.hello(token), observer.hello(token)])
      await client.req('codex.open', { agent: 'claude', claudeSdk: true })
      await client.req('codex.attach', untilCurrent)
      const cwd = path.join(root, 'background-claude')
      fs.mkdirSync(cwd, { recursive: true })
      send('background-thread', 'thread/start', { cwd })
      const created = await client.wait((f) => (f.msg as Frame)?.id === 'background-thread')
      const threadId = (((created.msg as Frame).result as Frame).thread as Frame).id
      send('background-turn', 'turn/start', { threadId, input: [{ type: 'text', text: '构建' }] })
      await client.wait((f) => f.agent === 'claude' && (f.msg as Frame)?.method === 'turn/completed')
      expect(await client.req('codex.status', { agent: 'claude' })).toMatchObject({ activeTurns: 0 })

      const snapshot = (threads: unknown[]) => ({ method: 'qingcode/backgroundTasks/snapshot', params: { threads } })
      const running = snapshot([{ threadId, tasks: [{ id: 'build', type: 'local_bash', description: '构建', startedAt: expect.any(Number) }] }])
      await observer.req('codex.attach', untilCurrent)
      expect(observer.all).toContainEqual({ t: 'codex.recv', seq: null, agent: 'claude', replay: true, msg: running })
      expect(await observer.req('codex.replay', untilCurrent)).toMatchObject({ events: [], backgroundTaskSnapshot: running })
      send('background-stop', 'qingcode/backgroundTasks/stop', { threadId, taskId: 'build' })
      await observer.wait((f) => (f.msg as Frame)?.method === 'qingcode/backgroundTasks/updated')
      expect(await observer.req('codex.replay', untilCurrent)).toMatchObject({ events: [], backgroundTaskSnapshot: snapshot([]) })
    } finally {
      observer.close()
      client.close()
    }
  }, 15_000)

  it('官方 CLI 状态栏通过本机 IPC 推送两个窗口，并按配置目录隔离', async () => {
    const client = new Client(endpoint)
    try {
      await client.hello(token)
      const directory = path.join(root, 'claude-profile')
      const resetsAt = Math.floor(Date.now() / 1000) + 600
      const publish = (profile: string) => {
        const result = spawnSync(process.execPath, [bundle, 'claude-statusline', '--state-dir', stateDir], {
          env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
          input: JSON.stringify({
            rate_limits: {
              five_hour: { used_percentage: 0, resets_at: resetsAt },
              seven_day: { used_percentage: 35, resets_at: resetsAt + 604_800 },
            },
          }),
          encoding: 'utf8',
          timeout: 5_000,
        })
        expect(result.status).toBe(0)
        expect(result.stdout).toBe('')
      }
      publish(directory)

      const opened = await client.req('codex.open', { agent: 'claude', claudeSdk: true, claudeConfigDir: directory })
      await client.req('codex.attach', { agent: 'claude', sinceSeq: opened.lastSeq })
      const snapshot = {
        limitId: 'claude-statusline',
        primary: { usedPercent: 0, resetsAt, windowDurationMins: 300 },
        secondary: { usedPercent: 35, resetsAt: resetsAt + 604_800, windowDurationMins: 10_080 },
        observedAt: expect.any(Number),
      }
      const readQuota = async (id: string) => {
        client.send({ t: 'codex.send', agent: 'claude', msg: { id, method: 'account/rateLimits/read' } })
        const response = await client.wait((frame) => frame.t === 'codex.recv' && (frame.msg as Frame)?.id === id)
        return (response.msg as Frame).result
      }
      const reading = await readQuota('cli-quota')
      expect(reading).toMatchObject({ rateLimits: snapshot })
      expect(await readQuota('cli-quota-again')).toEqual(reading)

      const otherProfile = path.join(root, 'other-claude-profile')
      await client.req('codex.open', { agent: 'claude', claudeSdk: true, claudeConfigDir: otherProfile })
      expect(await readQuota('other-quota')).toMatchObject({ rateLimits: { primary: null, secondary: null } })
      publish(otherProfile)
      const pushed = await client.wait((frame) => {
        const message = frame.msg as Frame | undefined
        const snapshot = (message?.params as Frame | undefined)?.rateLimits as Frame | undefined
        return frame.t === 'codex.recv' && frame.agent === 'claude'
          && message?.method === 'account/rateLimits/updated' && snapshot?.limitId === 'claude-statusline'
      })
      expect(pushed.msg).toMatchObject({ params: { rateLimits: snapshot } })
    } finally {
      client.close()
    }
  }, 15_000)

  it('Claude 单次任务要求 SDK 模式，切回终端后撤销已保存的安排', async () => {
    const client = new Client(endpoint)
    try {
      await client.hello(token)
      const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
      const input = {
        cwd: root, name: '定时发送', prompt: '总结项目', enabled: true, agent: 'claude',
        cadence: { frequency: 'once', date, time: '09:00', timeZone: 'UTC' },
      }
      await expect(client.req('schedule.upsert', input)).rejects.toThrow()
      await client.req('codex.open', { agent: 'claude', claudeSdk: true })
      const task = await client.req('schedule.upsert', input)
      expect(task.enabled).toBe(true)
      await client.req('codex.open', { agent: 'claude' })
      const args = { cwd: root, id: task.id }
      await expect(client.req('schedule.setEnabled', { ...args, enabled: true })).rejects.toThrow()
      await client.req('schedule.delete', args)
    } finally {
      client.close()
    }
  })

  it('启用 SDK 对话也不会隐式启动 Claude 周期任务', async () => {
    const client = new Client(endpoint)
    try {
      await client.hello(token)
      const directory = path.join(root, 'other-claude-profile')
      const opened = await client.req('codex.open', { agent: 'claude', claudeSdk: true, claudeConfigDir: directory })
      await client.req('codex.attach', { agent: 'claude', sinceSeq: opened.lastSeq })
      const input = {
        cwd: root, name: '每日总结', prompt: '总结项目', enabled: false, agent: 'claude',
        runtime: { claudeConfigDir: directory },
        cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
      }
      const task = await client.req('schedule.upsert', input)
      const args = { cwd: root, id: task.id }
      const run = await client.req('schedule.runNow', args)
      await expect.poll(() => client.req('schedule.runs', args)).toMatchObject([
        { id: run.runId, agent: 'claude', status: 'failed' },
      ])
    } finally {
      client.close()
    }
  })

  it('非法 agent 参数返回 params 错误，非法 codex.send.agent 触发协议错误帧', async () => {
    const client = new Client(endpoint)
    expect((await client.hello(token)).t).toBe('welcome')
    const res = await client.req('codex.status', { agent: 'other' }).catch((err: Error) => err)
    expect(res).toBeInstanceOf(Error)
    expect(String((res as Error).message)).toContain('agent')
    client.close()

    const invalid = new Client(endpoint)
    expect((await invalid.hello(token)).t).toBe('welcome')
    invalid.send({ t: 'codex.send', agent: 'other', msg: { id: 1, method: 'thread/list' } })
    const error = await invalid.wait((f) => f.t === 'error')
    expect(error.code).toBe('protocol')
    invalid.close()
  }, 30_000)

  it('强制重启 Claude 关闭旧查询，正在运行的 Codex 保持同一进程', async () => {
    const client = new Client(endpoint)
    try {
      await client.hello(token)
      const cwd = fs.mkdtempSync(path.join(root, 'project-'))
      const project = path.join(cwd, 'restart-claude')
      fs.mkdirSync(project)
      await client.req('codex.open', { codexPath })
      const codex = await client.req('codex.status')
      expect(codex.pid).toBeTypeOf('number')
      const opened = await client.req('codex.open', { agent: 'claude', claudeSdk: true })
      await client.req('codex.attach', { agent: 'claude', sinceSeq: opened.lastSeq })
      client.send({ t: 'codex.send', agent: 'claude', msg: { id: 'start', method: 'thread/start', params: { cwd: project } } })
      const started = await client.wait((frame) => frame.t === 'codex.recv' && (frame.msg as Frame).id === 'start')
      const threadId = (((started.msg as Frame).result as Frame).thread as Frame).id
      client.send({ t: 'codex.send', agent: 'claude', msg: { id: 'turn', method: 'turn/start', params: {
        threadId, input: [{ type: 'text', text: '等待' }],
      } } })
      await client.wait((frame) => frame.t === 'codex.recv' && (frame.msg as Frame).id === 'turn')
      expect(await client.req('codex.status', { agent: 'claude' })).toMatchObject({ activeTurns: 1 })

      expect(await client.req('agent.restart', { agent: 'claude', claudeSdk: true })).toEqual({ stoppedPids: [] })
      expect(fs.readFileSync(path.join(project, 'query-closed'), 'utf8')).toBe('closed')
      expect(await client.wait((frame) => frame.t === 'evt' && frame.name === 'codex.exited')).toMatchObject({
        payload: { agent: 'claude', restarting: true },
      })
      expect(await client.req('codex.status', { agent: 'claude' })).toMatchObject({ running: true, activeTurns: 0 })
      expect(await client.req('codex.status')).toEqual(codex)
    } finally {
      client.close()
    }
  }, 30_000)
})
