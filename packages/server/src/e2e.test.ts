import { createServer } from 'node:http'
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { OUTGOING_TRANSLATION_METHOD, REPLY_TRANSLATION_METHOD, PROJECT_BRIDGE, PROTOCOL_VERSION, QUOTA_ACTIVITY_EVENT, UNFINISHED_TURN_MESSAGE, FrameDecoder, encodeFrame } from '@qn/protocol'
import type { SystemProcessesResult } from '@qn/protocol'
import { build, type Plugin } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { logId } from './log'
import { resolvePaths } from './paths'
import { VERSION } from './version'

type Frame = Record<string, unknown>

const srcDir = path.dirname(fileURLToPath(import.meta.url))
const mainEntry = path.join(srcDir, 'main.ts')
const fakeCodex = path.resolve(srcDir, '../test/fake-codex.mjs')

interface Waiter {
  pred: (frame: Frame) => boolean
  resolve: (frame: Frame) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** 通过 connect --stdio 子进程与 daemon 通信的测试客户端。 */
class Bridge {
  readonly child: ChildProcess
  readonly all: Frame[] = []
  lastSeq = 0
  private readonly decoder = new FrameDecoder()
  private readonly queue: Frame[] = []
  private readonly waiters: Waiter[] = []
  private reqId = 0
  private stderr = ''

  constructor(bundle: string, stateDir: string) {
    this.child = spawn(
      process.execPath,
      [bundle, 'connect', '--stdio', '--state-dir', stateDir],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    this.child.stdout?.on('data', (chunk: Buffer) => {
      let frames: unknown[]
      try {
        frames = this.decoder.push(chunk)
      } catch {
        return
      }
      for (const frame of frames) {
        if (isRecord(frame)) this.onFrame(frame)
      }
    })
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8')
    })
    bridges.add(this)
  }

  private onFrame(frame: Frame): void {
    this.all.push(frame)
    if (frame.t === 'codex.recv' && typeof frame.seq === 'number') {
      this.lastSeq = Math.max(this.lastSeq, frame.seq)
    }
    const index = this.waiters.findIndex((w) => w.pred(frame))
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1)
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.resolve(frame)
      }
      return
    }
    this.queue.push(frame)
  }

  send(msg: unknown): void {
    this.child.stdin?.write(Buffer.from(encodeFrame(msg)))
  }

  take(pred: (frame: Frame) => boolean, timeoutMs = 8000): Promise<Frame> {
    const index = this.queue.findIndex(pred)
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0] as Frame)
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        pred,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter)
          if (i >= 0) this.waiters.splice(i, 1)
          reject(new Error(`等待消息超时；stderr=${this.stderr}`))
        }, timeoutMs),
      }
      this.waiters.push(waiter)
    })
  }

  async hello(token: string, protocol = PROTOCOL_VERSION, timeoutMs = 8000, clientVersion = '0.0.1'): Promise<Frame> {
    this.send({ t: 'hello', protocol, token, client: { name: 'e2e', version: clientVersion } })
    return this.take((f) => f.t === 'welcome' || f.t === 'error', timeoutMs)
  }

  async req(method: string, params?: unknown, timeoutMs = 8000): Promise<Frame> {
    const id = ++this.reqId
    this.send({
      t: 'req',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    })
    const res = await this.take((f) => f.t === 'res' && f.id === id, timeoutMs)
    if (res.ok !== true) {
      const error = isRecord(res.error) ? String(res.error.message) : '未知错误'
      throw new Error(`${method} 失败: ${error}`)
    }
    return (res.result ?? null) as Frame
  }

  close(): void {
    try {
      this.child.stdin?.destroy()
    } catch {
      // 已退出。
    }
    this.child.kill()
    bridges.delete(this)
  }
}

const bridges = new Set<Bridge>()
let root = ''
let stateDir = ''
let bundle = ''
let fakeLog = ''
let token = ''
let daemonPid = 0
let codexPath = ''

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function until(pred: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await sleep(50)
  }
  throw new Error('等待条件超时')
}

function alive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recvMsg(frame: Frame): Frame {
  return isRecord(frame.msg) ? frame.msg : {}
}

describe('server 端到端（daemon + connect --stdio + codex 中继）', () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-server-e2e-'))
    stateDir = path.join(root, 'state')
    bundle = path.join(root, 'qn-server.cjs')
    fakeLog = path.join(root, 'fake-codex.log')
    codexPath = JSON.stringify([process.execPath, fakeCodex, fakeLog])
    fs.mkdirSync(stateDir, { recursive: true })

    // 与 build.mjs 同配置，但产物落在临时目录，避免影响其它任务的 resources/。
    await build({
      entryPoints: [mainEntry],
      outfile: bundle,
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      logLevel: 'silent',
    })

    const result = spawnSync(
      process.execPath,
      [bundle, 'ensure', '--state-dir', stateDir],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true },
    )
    if (result.status !== 0) {
      throw new Error(`ensure 失败: ${result.status} ${result.stderr}`)
    }
    const parsed = JSON.parse(result.stdout.trim()) as {
      token: string
      version: string
      pid: number
      started: boolean
    }
    token = parsed.token
    daemonPid = parsed.pid
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.started).toBe(true)
    expect(parsed.pid).toBeGreaterThan(0)
  }, 90_000)

  afterAll(async () => {
    const shutdown = new Bridge(bundle, stateDir)
    const welcome = await shutdown.hello(token, PROTOCOL_VERSION, 800).catch(() => null)
    if (welcome?.t === 'welcome') {
      await shutdown.req('server.shutdown').catch(() => null)
    }
    shutdown.close()
    await until(() => !alive(daemonPid), 5_000).catch(() => null)
    if (alive(daemonPid)) {
      try {
        process.kill(daemonPid)
      } catch {
        // 已退出。
      }
    }
    for (const bridge of [...bridges]) bridge.close()
    await sleep(150)
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  it('version / hello-welcome / ping / fs.home', async () => {
    const version = spawnSync(process.execPath, [bundle, 'version'], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(version.status).toBe(0)
    expect(JSON.parse(version.stdout.trim())).toMatchObject({ protocol: PROTOCOL_VERSION })

    const bridge = new Bridge(bundle, stateDir)
    const hello = await bridge.hello(token)
    expect(hello.t).toBe('welcome')
    expect(hello.protocol).toBe(PROTOCOL_VERSION)
    expect(hello.pid).toBe(daemonPid)

    expect(await bridge.req('ping')).toMatchObject({ protocol: PROTOCOL_VERSION })
    expect((await bridge.req('fs.home')).path).toBeTypeOf('string')
    // term.open 的 agent 是对象，应交给终端模块校验，而不是被当作 Agent 路由参数拒绝。
    await expect(bridge.req('term.open', { cwd: root, agent: { kind: 'other' } })).rejects.toThrow(/agent\.kind/)
    bridge.close()

    for (const flag of ['--replace', '--force-replace']) {
      const same = spawnSync(
        process.execPath,
        [bundle, 'ensure', '--state-dir', stateDir, flag],
        { encoding: 'utf8', timeout: 15_000, windowsHide: true },
      )
      expect(same.status).toBe(0)
      expect(JSON.parse(same.stdout.trim())).toMatchObject({ started: false, pid: daemonPid, token, version: VERSION })
    }
  }, 30_000)

  it('两个连接同步稍后时间、取消和到期后的未读标记', async () => {
    const a = new Bridge(bundle, stateDir)
    const b = new Bridge(bundle, stateDir)
    try {
      await Promise.all([a.hello(token), b.hello(token)])
      const thread = { agent: 'pi', threadId: 'later-test' }
      const entry = { ...thread, at: Date.now() + 60000 }
      await a.req('thread.later.set', entry)
      expect(await b.take((f) => f.t === 'evt' && f.name === 'thread.tools')).toMatchObject({ payload: { later: [entry] } })
      expect(await b.req('thread.unread.list')).toMatchObject({ tools: { later: [entry], search: true, landed: true } })
      await b.req('thread.later.set', { ...thread, at: null })
      expect(await a.req('thread.unread.list')).toMatchObject({ tools: { later: [] } })
      await b.req('thread.later.set', { ...thread, at: Date.now() + 300 })
      expect(await a.take((f) => f.t === 'evt' && f.name === 'thread.unread'))
        .toMatchObject({ payload: { ...thread, unread: true } })
      expect(await a.req('thread.unread.list')).toMatchObject({ tools: { later: [] }, threads: [thread] })
      await a.req('thread.unread.set', { ...thread, unread: false })
    } finally {
      a.close()
      b.close()
    }
  })

  it('token 文件丢失或被改写后，ensure 仍能连回正在运行的 daemon', () => {
    const tokenFile = path.join(stateDir, 'run', 'token')
    for (const damage of [() => fs.rmSync(tokenFile), () => fs.writeFileSync(tokenFile, `${'0'.repeat(64)}\n`)]) {
      damage()
      const result = spawnSync(process.execPath, [bundle, 'ensure', '--state-dir', stateDir],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true })
      expect(result.stderr).toBe('')
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ pid: daemonPid, token })
    }
  }, 60_000)

  it.runIf(process.platform === 'win32')('旧版仍占用管道且不能恢复凭据时，本机和 SSH 复用隔离实例', async () => {
    const state = path.join(root, 'cleared')
    const original = resolvePaths(state)
    let rejected = 0
    const legacy = net.createServer((socket) => {
      socket.once('data', () => {
        rejected++
        socket.end(encodeFrame({ t: 'error', code: 'auth', message: 'token 校验失败' }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      legacy.once('error', reject)
      legacy.listen(original.endpoint, resolve)
    })
    const start = async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [bundle, 'ensure', '--state-dir', state],
        { timeout: 35_000, windowsHide: true })
      return JSON.parse(stdout) as { pid: number; endpoint: string; token: string }
    }
    let pid: number | undefined
    let bridge: Bridge | undefined
    try {
      const local = await start()
      pid = local.pid
      expect(local.endpoint).not.toBe(original.endpoint)
      expect(local.endpoint).toBe(resolvePaths(state).endpoint)
      const ssh = await start()
      expect(ssh.pid).toBe(local.pid)
      bridge = new Bridge(bundle, state)
      expect(await bridge.hello(ssh.token)).toMatchObject({ t: 'welcome', pid })
      expect(await bridge.req('ping')).toMatchObject({ protocol: PROTOCOL_VERSION })
      expect(rejected).toBe(2)
      await bridge.req('server.shutdown')
      await until(() => !alive(local.pid), 5_000)
    } finally {
      legacy.close()
      bridge?.close()
      if (pid && alive(pid)) process.kill(pid)
    }
  }, 90_000)

  it('仅对协商了协议 2 且请求二进制的下载返回原始字节', async () => {
    const bytes = Buffer.from([0, 10, 128, 255])
    const params = { root, path: 'download.bin' }
    fs.writeFileSync(path.join(root, params.path), bytes)
    for (const protocol of [1, 2]) {
      const bridge = new Bridge(bundle, stateDir)
      try {
        expect(await bridge.hello(token, protocol)).toMatchObject({ t: 'welcome', protocol })
        const normal = await bridge.req('fs.project.read', params)
        expect(normal.content).toBe(bytes.toString('base64'))
        const chunk = await bridge.req('fs.project.read', { ...params, binary: true })
        expect(chunk.content).toEqual(protocol === 1 ? normal.content : new Uint8Array(bytes))
        expect(chunk.version).toBe(normal.version)
        expect(chunk.length).toBe(bytes.length)
      } finally {
        bridge.close()
      }
    }
  })

  it('项目 CLI 只把请求送到登记的电脑，目标按真实目录核对信任范围', async () => {
    const desktop = new Bridge(bundle, stateDir)
    const another = new Bridge(bundle, stateDir)
    const exec = promisify(execFile)
    const trustRoot = fs.realpathSync(fs.mkdtempSync(path.join(root, 'trusted-')))
    const inside = path.join(trustRoot, 'project with spaces')
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(root, 'other-')))
    const escape = path.join(trustRoot, 'link')
    fs.mkdirSync(inside)
    fs.symlinkSync(outside, escape, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await desktop.hello(token)
      await another.hello(token)
      const { argv } = await desktop.req(PROJECT_BRIDGE.open) as { argv: string[] }
      const call = exec(argv[0]!, [...argv.slice(1), 'add', '--name', 'Example'], { cwd: inside, timeout: 5000 })
      const { payload } = await desktop.take((frame) => frame.name === PROJECT_BRIDGE.event)
      expect(payload).toMatchObject({ action: { operation: 'add', path: fs.realpathSync(inside), name: 'Example' } })
      expect(another.all.some((frame) => frame.name === PROJECT_BRIDGE.event)).toBe(false)
      const id = (payload as { id: string }).id
      await another.req(PROJECT_BRIDGE.reply, { id, ok: true, data: 'wrong desktop' })
      await desktop.req(PROJECT_BRIDGE.reply, { id, ok: true, data: 'owning desktop' })
      const { stdout } = await call
      expect(JSON.parse(stdout)).toEqual({ ok: true, data: 'owning desktop' })
      expect(await desktop.req(PROJECT_BRIDGE.directory, { path: inside, trustRoot }))
        .toMatchObject({ path: fs.realpathSync(inside), withinTrustRoot: true })
      expect(await desktop.req(PROJECT_BRIDGE.directory, { path: escape, trustRoot }))
        .toMatchObject({ path: fs.realpathSync(outside), withinTrustRoot: false })
    } finally {
      desktop.close()
      another.close()
    }
  })

  it('system.metrics 返回目标机的 CPU 和内存占用', async () => {
    const bridge = new Bridge(bundle, stateDir)
    await bridge.hello(token)
    const metrics = await bridge.req('system.metrics')
    bridge.close()

    expect(metrics.cpuThreads).toBe(os.cpus().length)
    expect(metrics.cpuUsage).toBeGreaterThanOrEqual(0)
    expect(metrics.cpuUsage).toBeLessThanOrEqual(100)
    expect(metrics.memoryTotal).toBe(os.totalmem())
    expect(metrics.memoryUsed).toBeGreaterThanOrEqual(0)
    expect(metrics.memoryUsed).toBeLessThanOrEqual(os.totalmem())
  })

  it('system.processes 返回 daemon 自身的进程占用，直连之外的客户端第二次采样带 CPU', async () => {
    const bridge = new Bridge(bundle, stateDir)
    await bridge.hello(token)
    const first = await bridge.req('system.processes') as SystemProcessesResult
    const second = await bridge.req('system.processes')
    bridge.close()

    expect(first.cpuUsage).toBeNull()
    expect(first.server.processes).toBeGreaterThanOrEqual(1)
    expect(first.server.memory).toBeGreaterThan(0)
    expect(first.memoryTotal).toBe(os.totalmem())
    expect(first.memoryMetric).toBe(process.platform === 'win32' ? 'working-set' : 'rss')
    expect(first.terminals).toEqual([])
    expect(second.memoryUsed).toBeGreaterThanOrEqual(0)
  }, 30_000)

  it('读取插件状态不会启动 Codex', async () => {
    const bridge = new Bridge(bundle, stateDir)
    await bridge.hello(token)
    try {
      await expect(bridge.req('plugins.codexInstalled', {})).rejects.toThrow('Codex 尚未运行')
      expect(await bridge.req('codex.status')).toMatchObject({ running: false })
    } finally {
      bridge.close()
    }
  })

  it('分页回放用较大但有上限的 RPC 页，保留后续游标', async () => {
    const bridge = new Bridge(bundle, stateDir)
    try {
      await bridge.hello(token)
      const opened = await bridge.req('codex.open', { codexPath }, 15_000)
      bridge.send({ t: 'codex.send', msg: { id: 'backlog', method: 'fake/replayBacklog' } })
      await bridge.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'backlog')

      const first = await bridge.req('codex.replay', { sinceSeq: opened.lastSeq })
      expect(first.next).toMatchObject({ throughSeq: first.lastSeq })
      const next = await bridge.req('codex.replay', first.next)
      expect(next.next).toBeNull()
      const itemIds = (events: unknown) => (events as Array<{ msg: { method?: string; params?: { itemId?: string } } }>)
        .filter(({ msg }) => msg.method === 'item/commandExecution/outputDelta')
        .map(({ msg }) => msg.params?.itemId)
      expect(itemIds(first.events)).toHaveLength(31)
      expect([...itemIds(first.events), ...itemIds(next.events)]).toEqual(Array.from({ length: 40 }, (_, index) => String(index)))
    } finally {
      bridge.close()
    }
  })

  it('codex.open → 请求 id 还原 / 通知广播 / 审批首响应 / 重连 attach', async () => {
    const a = new Bridge(bundle, stateDir)
    expect((await a.hello(token)).t).toBe('welcome')

    // 测试钩子：codexPath 传 JSON 数组 [可执行文件, ...参数]。
    const opened = await a.req('codex.open', { codexPath }, 15_000)
    expect(opened.lastSeq).toBeTypeOf('number')
    expect(opened.codexVersion).toBe('0.172.0')
    expect(opened.initialize).toMatchObject({ userAgent: 'fake-codex/0.172.0' })
    expect(await a.req('plugins.codexInstalled', {})).toEqual({
      plugins: [{ id: 'notes@configured', name: 'notes', version: '1.0.0', enabled: false, marketplace: 'configured', source: 'git' }],
      partial: true,
    })
    await expect(a.req('plugins.codexInstalled', { codexHome: root })).rejects.toThrow('Codex 当前使用其他配置目录')

    const attached = await a.req('codex.attach', { sinceSeq: opened.lastSeq })
    expect(attached.truncated).toBe(false)
    expect(await a.take((f) => f.t === 'evt' && f.name === QUOTA_ACTIVITY_EVENT)).toMatchObject({
      payload: { agent: 'codex', active: false, idleForMs: null, attached: true },
    })

    a.send({ t: 'codex.send', msg: { id: 7, method: 'thread/start', params: { cwd: root } } })
    const forwarded = await a.take(
      (f) => f.t === 'codex.recv' && recvMsg(f).id === 7 && f.seq === null,
    )
    expect(recvMsg(forwarded).result).toMatchObject({ thread: { id: 'thread-1' } })

    await a.take((f) => f.t === 'codex.recv' && recvMsg(f).method === 'turn/started')
    expect(await a.take((f) => f.t === 'evt' && f.name === QUOTA_ACTIVITY_EVENT)).toMatchObject({
      payload: { agent: 'codex', active: true, attached: false },
    })
    await a.take((f) => f.t === 'codex.recv' && recvMsg(f).method === 'item/agentMessage/delta')
    const approval = await a.take(
      (f) => f.t === 'codex.recv' && recvMsg(f).method === 'item/commandExecution/requestApproval',
    )
    expect(recvMsg(approval).id).toBe('approval-1')
    expect(approval.seq).toBeTypeOf('number')

    const replayClient = new Bridge(bundle, stateDir)
    try {
      await replayClient.hello(token)
      const snapshot = await replayClient.req('codex.replay', { sinceSeq: Number.MAX_SAFE_INTEGER })
      expect(snapshot).toMatchObject({ truncated: false, next: null,
        events: [{ seq: approval.seq, msg: { id: 'approval-1' } }],
        pendingInteractionIds: ['approval-1'],
      })
      expect(replayClient.all.some((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'approval-1')).toBe(false)
    } finally {
      replayClient.close()
    }

    await until(async () => {
      const status = await a.req('codex.status')
      return status.running === true && Number(status.activeTurns) >= 1
    })
    // 关系图按机器聚合，查询 pi 时也能看见 Codex 的活动；单个 Agent 的计数不变。
    expect(await a.req('codex.status', { agent: 'pi', chatActivity: 'structured' }))
      .toMatchObject({ activeTurns: 0, chatActive: true })

    // 两个客户端响应同一审批：第一个生效，其余忽略。
    a.send({ t: 'codex.send', msg: { id: 'approval-1', result: { decision: 'accept' } } })
    a.send({ t: 'codex.send', msg: { id: 'approval-1', result: { decision: 'decline' } } })
    await a.take((f) => f.t === 'codex.recv' && recvMsg(f).method === 'turn/completed')
    expect(await a.req('codex.replay', { sinceSeq: Number.MAX_SAFE_INTEGER })).toMatchObject({ pendingInteractionIds: [] })
    expect(await a.take((f) => f.t === 'evt' && f.name === QUOTA_ACTIVITY_EVENT)).toMatchObject({
      payload: { agent: 'codex', active: false, idleForMs: expect.any(Number), attached: false },
    })
    await sleep(200)
    const lines = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('accept')

    await until(async () => Number((await a.req('codex.status')).activeTurns) === 0)
    expect(await a.req('codex.status', { chatActivity: 'all' })).toMatchObject({ running: true, chatActive: false })

    // 记录断开时的 seq，断开期间假 codex 继续产生 tick，再用新连接回放。
    const since = a.lastSeq
    a.close()
    await sleep(250)

    const b = new Bridge(bundle, stateDir)
    expect((await b.hello(token)).t).toBe('welcome')
    const replay = await b.req('codex.attach', { sinceSeq: since })
    expect(replay.lastSeq).toBeGreaterThan(since)
    expect(replay.truncated).toBe(false)
    const activity = await b.take((f) => f.t === 'evt' && f.name === QUOTA_ACTIVITY_EVENT)
    expect(activity).toMatchObject({ payload: { agent: 'codex', active: false, idleForMs: expect.any(Number), attached: true } })
    const replayed = await b.take(
      (f) => f.t === 'codex.recv' && typeof f.seq === 'number' && f.seq > since,
    )
    expect(replayed.seq).toBeGreaterThan(since)
    expect(replayed.replay).toBe(true)
    // 回放帧必须在 attach 的 res 之前下发。
    const replayIndex = b.all.indexOf(replayed)
    const resIndex = b.all.findIndex((f) => f.t === 'res' && f.result === replay)
    expect(replayIndex).toBeGreaterThanOrEqual(0)
    expect(b.all.indexOf(activity)).toBeLessThan(replayIndex)
    expect(resIndex).toBeGreaterThan(replayIndex)
    b.close()
  }, 60_000)

  it('codex 退出时未完成请求报错、广播 codex.exited，且 codex.open 可重启', async () => {
    const bridge = new Bridge(bundle, stateDir)
    expect((await bridge.hello(token)).t).toBe('welcome')
    await bridge.req('codex.open', { codexPath }, 15_000)

    bridge.send({ t: 'codex.send', msg: { id: 99, method: 'fake/hang' } })
    bridge.send({ t: 'codex.send', msg: { method: 'fake/exit' } })

    const failed = await bridge.take(
      (f) => f.t === 'codex.recv' && recvMsg(f).id === 99 && isRecord(recvMsg(f).error),
    )
    expect(failed.seq).toBeNull()
    expect(recvMsg(failed).error).toMatchObject({ code: -32000 })
    const exited = await bridge.take((f) => f.t === 'evt' && f.name === 'codex.exited')
    expect(exited.payload).toMatchObject({ code: 3 })

    const reopened = await bridge.req('codex.open', { codexPath }, 15_000)
    expect(reopened.initialize).toMatchObject({ userAgent: 'fake-codex/0.172.0' })
    bridge.close()
  }, 60_000)

  it('外部换号只提示，确认后再次检查账号，等待审批时不重启', async () => {
    const bridge = new Bridge(bundle, stateDir)
    const fixture = fakeLog + '.email'
    try {
      await bridge.hello(token)
      const opened = await bridge.req('codex.open', { codexPath })
      await bridge.req('codex.attach', { sinceSeq: opened.lastSeq })
      const before = await bridge.req('codex.status')
      const check = (confirm?: unknown) => bridge.req('codex.accountSync', { confirm })
      expect(await check()).toEqual({ state: 'unchanged' })
      fs.writeFileSync(fixture, 'second@example.test')
      const changed = await check()
      expect(changed).toEqual({ state: 'changed', confirmation: expect.any(String) })
      expect((await bridge.req('codex.status')).pid).toBe(before.pid)
      fs.writeFileSync(fixture, 'third@example.test')
      const current = await check(changed.confirmation)
      expect(current.state).toBe('changed')
      expect(current.confirmation).not.toBe(changed.confirmation)
      bridge.send({ t: 'codex.send', msg: { id: 111, method: 'thread/start' } })
      await bridge.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'approval-1')
      await expect(check(current.confirmation)).rejects.toThrow('任务结束后重试')
      expect((await bridge.req('codex.status')).pid).toBe(before.pid)
      bridge.send({ t: 'codex.send', msg: { id: 'approval-1', result: { decision: 'decline' } } })
      await bridge.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).method === 'turn/completed')
      expect(await check(current.confirmation)).toEqual({ state: 'restarted' })
      expect(await bridge.take((frame) => frame.t === 'evt' && frame.name === 'codex.exited')).toMatchObject({
        payload: { agent: 'codex', restarting: true, accountChanged: true },
      })
      expect((await bridge.req('codex.status')).pid).not.toBe(before.pid)
      expect(await check(current.confirmation)).toEqual({ state: 'unchanged' })
      expect(JSON.stringify(bridge.all)).not.toContain('@example.test')
    } finally {
      fs.rmSync(fixture, { force: true })
      bridge.close()
    }
  }, 30_000)

  it('强制重启正在运行的 Codex，取消未决请求并延续回放序号', async () => {
    const bridge = new Bridge(bundle, stateDir)
    const observer = new Bridge(bundle, stateDir)
    try {
      expect((await bridge.hello(token)).pid).toBe(daemonPid)
      expect((await observer.hello(token)).pid).toBe(daemonPid)
      const opened = await bridge.req('codex.open', { codexPath })
      await bridge.req('codex.attach', { sinceSeq: opened.lastSeq })
      bridge.send({ t: 'codex.send', msg: { id: 101, method: 'thread/start' } })
      const approval = await bridge.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'approval-1')
      bridge.send({ t: 'codex.send', msg: { id: 102, method: 'fake/hang' } })
      const before = await bridge.req('codex.status')
      expect(before).toMatchObject({ pid: expect.any(Number), activeTurns: 1 })

      await expect(bridge.req('agent.restart', { agent: 'codex', codexPath, codexHome: 'relative' }))
        .rejects.toThrow('CODEX_HOME')
      expect(await bridge.req('codex.status')).toEqual(before)
      const restarted = await bridge.req('agent.restart', { agent: 'codex', codexPath })
      expect(restarted).toEqual({ stoppedPids: [before.pid], pid: expect.any(Number) })
      expect(restarted.pid).not.toBe(before.pid)
      expect(await observer.take((frame) => frame.t === 'evt' && frame.name === 'codex.exited')).toMatchObject({
        payload: { agent: 'codex', restarting: true },
      })
      expect(await bridge.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 102)).toMatchObject({
        msg: { error: { code: -32000 } },
      })
      expect(alive(before.pid as number)).toBe(false)
      expect(await bridge.req('codex.status')).toMatchObject({ running: true, activeTurns: 0 })
      expect(await observer.req('codex.attach', { sinceSeq: 0 })).toMatchObject({ truncated: true })
      expect(observer.all.some((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'approval-1')).toBe(false)

      bridge.send({ t: 'codex.send', msg: { id: 103, method: 'thread/start' } })
      const next = await observer.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'approval-1')
      expect(next.seq).toBeGreaterThan(approval.seq as number)
      bridge.send({ t: 'codex.send', msg: { id: 'approval-1', result: { decision: 'decline' } } })
    } finally {
      bridge.close()
      observer.close()
    }
  }, 60_000)

  it('强制重启经外壳启动的 Codex，外壳内的 app-server 忽略 stdin 关闭也要退出', async () => {
    const pidFile = path.join(root, 'native-codex.pid')
    const native = path.join(root, 'native-codex.mjs')
    const shim = path.join(root, 'shim-codex.mjs')
    // npm 安装的 codex 就是这种结构：Node 外壳继承 stdio 启动原生程序。
    fs.writeFileSync(native, `
      import fs from 'node:fs'
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      // 模拟卡住的 app-server：stdin 关闭或 stdout 断开都不退出。
      process.exit = () => {}
      process.stdout.on('error', () => {})
      await import(${JSON.stringify(pathToFileURL(fakeCodex).href)})
    `)
    fs.writeFileSync(shim, `
      import { spawn } from 'node:child_process'
      spawn(process.execPath, [${JSON.stringify(native)}], { stdio: 'inherit', windowsHide: true })
        .on('exit', (code) => process.exit(code ?? 1))
    `)
    const shimPath = JSON.stringify([process.execPath, shim])
    const bridge = new Bridge(bundle, stateDir)
    try {
      await bridge.hello(token)
      await bridge.req('agent.restart', { agent: 'codex', codexPath: shimPath }, 15_000)
      const shimPid = (await bridge.req('codex.status')).pid as number
      const nativePid = Number(fs.readFileSync(pidFile, 'utf8'))
      expect(nativePid).not.toBe(shimPid)
      const restarted = await bridge.req('agent.restart', { agent: 'codex', codexPath }, 15_000)
      expect(restarted.stoppedPids).toEqual([shimPid])
      expect(alive(shimPid)).toBe(false)
      expect(alive(nativePid)).toBe(false)
    } finally {
      bridge.close()
    }
  }, 60_000)

  const hasPythonPty = process.platform !== 'win32' &&
    spawnSync('python3', ['-I', '-c', 'import pty, termios'], { timeout: 5000 }).status === 0
  const replaceCases = [
    { work: 'idle', force: false, label: '空闲时重启' },
    { work: 'done', force: false, label: 'Agent 已完成且终端仍存活时自动替换' },
    { work: 'terminal', force: false, label: '保留活跃终端，关闭终端后重启' },
    { work: 'terminal', force: true, label: '强制更新时中断活跃终端并重启' },
    { work: 'run', force: true, label: '保留运行配置，强制更新时终止整个进程组' },
  ].filter(({ work }) => work === 'idle' || (work === 'run' ? process.platform !== 'win32' : hasPythonPty))
  it('routes live and new conversations to separate server builds on one connection', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'rolling-'))
    const state = path.join(dir, 'state')
    const install = async (version: string) => {
      const file = path.join(dir, version + '.cjs')
      await build({
        entryPoints: [mainEntry], outfile: file, bundle: true, platform: 'node', target: 'node18',
        format: 'cjs', logLevel: 'silent', banner: { js: '/* qn-session-abi=1 */' },
        define: { __QN_RELEASE_VERSION__: JSON.stringify(version) },
      })
      const result = spawnSync(process.execPath, [file, 'ensure', '--state-dir', state],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true })
      expect(result.status).toBe(0)
      return JSON.parse(result.stdout) as { pid: number; token: string }
    }
    const old = await install('1.0.0')
    const bridge = new Bridge(bundle, state)
    const fake = path.join(dir, 'provider.cjs')
    fs.writeFileSync(fake, `
      const send = m => console.log(JSON.stringify(m))
      const threadId = 't-' + process.pid
      const turn = { id: 'turn-' + process.pid, status: 'inProgress' }
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { method, id, result, params } = JSON.parse(line)
        if (method === 'thread/resume') {
          send({ id, result: { thread: { id: params.threadId } } })
        } else if (method === 'turn/start') {
          send({ id, result: { pid: process.pid } })
        } else if (method === 'thread/start') {
          send({ id, result: { thread: { id: threadId } } })
          send({ method: 'turn/started', params: { threadId, turn } })
          send({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: turn.id } })
        } else if (id === 1 && result) {
          send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
        } else if (id) send({ id, result: { pid: process.pid } })
      })
    `)
    const start = async (id: string) => {
      bridge.send({ t: 'codex.send', msg: { id, method: 'thread/start', params: { cwd: dir } } })
      const approval = await bridge.take(f => recvMsg(f).method === 'item/commandExecution/requestApproval')
      return recvMsg(approval)
    }
    try {
      await bridge.hello(old.token, PROTOCOL_VERSION, 8000, '1.1.0')
      await bridge.req('codex.open', { codexPath: JSON.stringify([process.execPath, fake]) })
      await bridge.req('codex.attach', { sinceSeq: 0 })
      const terminal = hasPythonPty ? await bridge.req('term.open', { cwd: dir, shell: '/bin/sh', backend: 'python' }) : null
      const first = await start('a')
      expect(first.id).toBe(1)
      const oldPid = (await bridge.req('codex.status')).pid
      expect((await install('1.1.0')).pid).toBe(old.pid)
      await until(async () => ((await bridge.req('ping')).sessionAgents as string[] | undefined)?.includes('codex') === true)
      const newPid = (await bridge.req('codex.status')).pid
      expect(newPid).not.toBe(oldPid)
      const second = await start('b')
      expect(second.id).not.toEqual(first.id)
      expect(await bridge.req('codex.status')).toMatchObject({ activeTurns: 2 })
      const replay = await bridge.req('codex.replay', { sinceSeq: 0 })
      expect(replay.pendingInteractionIds).toEqual([first.id, second.id])
      expect(await bridge.req('ping')).toMatchObject({ previousTurns: 1, previousTerminals: terminal ? 1 : 0 })
      if (terminal) {
        const next = await bridge.req('term.open', { cwd: dir, shell: '/bin/sh', backend: 'python' })
        expect(await bridge.req('term.attach', { termId: terminal.termId, sinceSeq: 0 })).toMatchObject({ alive: true })
        expect(await bridge.req('ping')).toMatchObject({ previousTerminals: 1 })
        await bridge.req('term.close', { termId: terminal.termId })
        await bridge.req('term.close', { termId: next.termId })
      }
      for (const [approval, pid] of [[first, oldPid], [second, newPid]] as const) {
        bridge.send({ t: 'codex.send', msg: { id: approval.id, result: { decision: 'decline' } } })
        expect(recvMsg(await bridge.take(f => recvMsg(f).method === 'turn/completed')).params)
          .toMatchObject({ threadId: 't-' + String(pid) })
        if (pid === oldPid) {
          await until(() => !alive(Number(oldPid)), 12_000)
          expect(await bridge.req('codex.status')).toMatchObject({ activeTurns: 1 })
          bridge.send({ t: 'codex.send', msg: { id: 'continued', method: 'turn/start',
            params: { threadId: 't-' + String(oldPid), input: [] } } })
          expect(recvMsg(await bridge.take(f => recvMsg(f).id === 'continued')).result).toMatchObject({ pid: newPid })
        }
      }
      await bridge.req('server.awaitIdle')
      expect(await bridge.req('codex.status')).toMatchObject({ activeTurns: 0 })
    } finally {
      await bridge.req('server.shutdown').catch(() => {})
      bridge.close()
      await until(() => !alive(old.pid)).catch(() => { if (alive(old.pid)) process.kill(old.pid) })
    }
  }, 60_000)

  it.each(replaceCases)('ensure 版本不同时 $label', async ({ work, force }) => {
    const oldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-server-replace-'))
    const oldBundle = path.join(oldRoot, 'qn-server-old.cjs')
    const replaceState = path.join(oldRoot, 'state')
    const heartbeat = path.join(oldRoot, 'workspace-heartbeat')
    let replacePid = 0
    let writerPid: number | undefined
    let runPid: number | undefined
    try {
      // 用插件把 package.json 内联版本换成旧版，模拟已部署的旧 daemon。
      const oldVersion: Plugin = {
        name: 'old-version',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /\.\.\/package\.json$/ }, (args) => ({
            path: args.path,
            namespace: 'old-version',
          }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'old-version' }, () => ({
            contents: JSON.stringify({ version: '0.0.0' }),
            loader: 'json',
          }))
        },
      }
      // 只推进测试终端的时钟，避免用例实际等待一分钟。
      const advanceClock = path.join(oldRoot, 'advance-clock')
      const entry = work === 'done' ? path.join(oldRoot, 'terminal-entry.cjs') : mainEntry
      if (work === 'done') fs.writeFileSync(entry, `
        const { setTerminalManagerForTest, TerminalManager } = require(${JSON.stringify(path.join(srcDir, 'terminal/index.ts'))})
        setTerminalManagerForTest(new TerminalManager({
          now: () => Date.now() + (require('node:fs').existsSync(${JSON.stringify(advanceClock)}) ? 61000 : 0)
        }))
        require(${JSON.stringify(mainEntry)})
      `)
      await build({
        entryPoints: [entry],
        outfile: oldBundle,
        bundle: true,
        platform: 'node',
        target: 'node18',
        format: 'cjs',
        plugins: [oldVersion],
        logLevel: 'silent',
      })

      const old = spawnSync(
        process.execPath,
        [oldBundle, 'ensure', '--state-dir', replaceState],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true },
      )
      expect(old.status).toBe(0)
      const oldInfo = JSON.parse(old.stdout.trim()) as { version: string; pid: number; token: string }
      replacePid = oldInfo.pid
      expect(oldInfo.version).toBe('0.0.0')

      if (work === 'idle') {
        const staged = spawnSync(
          process.execPath,
          [bundle, 'ensure', '--state-dir', replaceState],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true },
        )
        expect(staged.status).toBe(0)
        expect(JSON.parse(staged.stdout)).toMatchObject({
          started: false, pid: oldInfo.pid, version: oldInfo.version, stale: true,
        })
        const bridge = new Bridge(oldBundle, replaceState)
        try {
          expect((await bridge.hello(oldInfo.token)).t).toBe('welcome')
          // 模拟升级前仍持有对话写锁的 app-server，关闭 stdin 和 SIGTERM 都不能让它立即退出。
          const slowWriter = JSON.stringify([process.execPath, '-e', `
            process.on('SIGTERM', () => {})
            setTimeout(() => process.exit(0), 15000)
            require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
              const { id } = JSON.parse(line)
              if (id) console.log(JSON.stringify({ id, result: {} }))
            })
          `])
          await bridge.req('codex.open', { codexPath: slowWriter })
          writerPid = (await bridge.req('codex.status')).pid as number
          expect(alive(writerPid)).toBe(true)
          expect(await bridge.req('server.awaitIdle')).toEqual({})
        } finally {
          bridge.close()
        }
      }
      if (work === 'done') {
        const bridge = new Bridge(oldBundle, replaceState)
        try {
          await bridge.hello(oldInfo.token)
          const piPath = path.join(oldRoot, 'fake-pi')
          fs.writeFileSync(piPath, "#!/bin/sh\nprintf '\\033]7501;state=done\\007'\nexec sleep 30\n", { mode: 0o700 })
          await bridge.req('term.open', { cwd: oldRoot, agent: { kind: 'pi', runtime: { piPath } }, backend: 'python' })
          await until(async () => {
            const { terminals } = await bridge.req('term.list')
            return Array.isArray(terminals) && terminals[0]?.status?.state === 'done'
          })
          await expect(bridge.req('server.shutdown', { whenIdle: true })).rejects.toThrow('有进行中的')
          // 默认关闭空闲休眠时，存活终端始终阻止升级。显式启用后再验证已完成的可续接终端。
          await bridge.req('term.hibernate', { idleMs: 30 * 60_000 })
          const idle = bridge.req('server.awaitIdle')
          await bridge.req('ping')
          fs.writeFileSync(advanceClock, '')
          expect(await idle).toEqual({})
          expect(await bridge.req('term.list')).toMatchObject({ terminals: [{ alive: true }] })
        } finally {
          bridge.close()
        }
      } else if (work !== 'idle') {
        const bridge = new Bridge(oldBundle, replaceState)
        try {
          expect((await bridge.hello(oldInfo.token)).t).toBe('welcome')
          let termId: unknown
          if (work === 'terminal') {
            const opened = await bridge.req('term.open', { cwd: oldRoot, shell: '/bin/sh', backend: 'python' })
            termId = opened.termId
          } else {
            fs.writeFileSync(path.join(oldRoot, 'workspace-child.cjs'), [
              'const fs = require("node:fs")',
              'process.on("SIGTERM", () => {})',
              'setInterval(() => fs.appendFileSync("workspace-heartbeat", "."), 25)',
              'setTimeout(() => process.exit(0), 15_000).unref()',
            ].join('\n'))
            const opened = await bridge.req('run.start', {
              cwd: oldRoot,
              task: { type: 'command', target: '"$QN_RUN_NODE" workspace-child.cjs & wait', env: { QN_RUN_NODE: process.execPath } },
            })
            runPid = Number(opened.pid)
            expect(runPid).toBeGreaterThan(0)
            await until(() => fs.existsSync(heartbeat))
          }
          await expect(bridge.req('server.shutdown', { whenIdle: true })).rejects.toThrow('有进行中的对话或终端')
          const deferred = spawnSync(
            process.execPath,
            [bundle, 'ensure', '--state-dir', replaceState, '--replace'],
            { encoding: 'utf8', timeout: 30_000, windowsHide: true },
          )
          expect(deferred.status).toBe(0)
          expect(JSON.parse(deferred.stdout)).toMatchObject({
            started: false,
            version: oldInfo.version,
            pid: oldInfo.pid,
            stale: true,
          })
          bridge.send({ t: 'req', id: 900, method: 'server.awaitIdle' })
          await bridge.req('ping')
          expect(bridge.all.find((frame) => frame.t === 'res' && frame.id === 900)).toBeUndefined()
          if (work === 'terminal') {
            expect(await bridge.req('term.attach', { termId, sinceSeq: 0 })).toMatchObject({ alive: true })
            if (!force) {
              await bridge.req('term.close', { termId })
              const idle = await bridge.take((frame) => frame.t === 'res' && frame.id === 900, 3_000)
              expect(idle).toMatchObject({ ok: true, result: {} })
            }
          } else {
            expect(await bridge.req('run.list')).toMatchObject({ runs: [{ pid: runPid }] })
            const size = fs.statSync(heartbeat).size
            await until(() => fs.statSync(heartbeat).size > size)
          }
        } finally {
          bridge.close()
        }
      }

      const replaced = spawnSync(
        process.execPath,
        [bundle, 'ensure', '--state-dir', replaceState, force ? '--force-replace' : '--replace'],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true },
      )
      expect(replaced.status).toBe(0)
      const info = JSON.parse(replaced.stdout.trim()) as {
        version: string
        pid: number
        token: string
        started: boolean
      }
      replacePid = info.pid
      expect(info.started).toBe(true)
      expect(info.version).toBe(VERSION)
      expect(info.pid).not.toBe(oldInfo.pid)
      expect(info.token).toBe(oldInfo.token)
      if (writerPid) {
        expect(alive(writerPid)).toBe(false)
        writerPid = undefined
      }

      const bridge = new Bridge(bundle, replaceState)
      expect((await bridge.hello(info.token)).t).toBe('welcome')
      if (force) {
        expect(await bridge.req('term.list')).toMatchObject({ terminals: [] })
        await until(() => !alive(oldInfo.pid), 5_000)
      }
      if (work === 'run') {
        expect(await bridge.req('run.list')).toMatchObject({ runs: [] })
        const size = fs.statSync(heartbeat).size
        await sleep(200)
        expect(fs.statSync(heartbeat).size).toBe(size)
        runPid = undefined
      }
      expect(await bridge.req('server.shutdown')).toEqual({})
      bridge.close()
      await until(() => !alive(info.pid), 5_000)
    } finally {
      if (writerPid && alive(writerPid)) process.kill(writerPid, 'SIGKILL')
      if (runPid) {
        try {
          process.kill(-runPid, 'SIGKILL')
        } catch {
          // 进程组可能已退出。
        }
      }
      if (replacePid && alive(replacePid)) process.kill(replacePid)
      fs.rmSync(oldRoot, { recursive: true, force: true })
    }
  }, 90_000)

  it('translates on the daemon and restores the original over a second connection', async () => {
    const dir = path.join(root, 'translate')
    const started = spawnSync(process.execPath, [bundle, 'ensure', '--state-dir', dir], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    })
    const info = JSON.parse(started.stdout) as { pid: number; token: string }
    const a = new Bridge(bundle, dir)
    const b = new Bridge(bundle, dir)
    const calls: string[] = []
    let completeTranslation!: () => void
    const translationResponse = new Promise<void>(resolve => { completeTranslation = resolve })
    const api = createServer(async (request, response) => {
      let body = ''
      for await (const piece of request) body += piece
      calls.push(JSON.parse(body).messages[1].content)
      await translationResponse
      const content = calls.at(-1) === 'Done.' ? '已完成。' : 'Check the login page.'
      response.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
    try {
      await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
      const address = api.address()
      if (!address || typeof address === 'string') throw new Error('Missing test address')
      await a.hello(info.token)
      await b.hello(info.token)
      expect(await a.req('codex.open', { codexPath })).toMatchObject({ capabilities: { messageTranslation: true } })
      await b.req('codex.open', { codexPath })
      await b.req('codex.attach', { sinceSeq: 0 })
      await a.req('codex.attach', { sinceSeq: 0 })
      const threadId = 'translation-test'
      const clientUserMessageId = 'aa65e642-dcdc-4482-bc1e-ab3e54acc74b'
      const original = '检查登录页面。'
      const apiKey = 'not-for-client-readback'
      await a.req('translation.configure', { agent: 'codex', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        model: 'test', language: 'English', apiKey, enabled: true, translateReplies: true, replyMode: 'manual' })
      expect(await b.req('translation.read', { threadId })).toMatchObject({ active: true, hasKey: true })
      a.send({ t: 'codex.send', msg: { id: 78, method: 'turn/start', params: {
        threadId, clientUserMessageId,
        input: [{ type: 'text', text: original, text_elements: [] }],
      } } })
      const began = await b.take(f => recvMsg(f).method === OUTGOING_TRANSLATION_METHOD)
      expect(recvMsg(began)).toMatchObject({ params: { threadId, clientUserMessageId, startedAt: expect.any(Number) } })
      expect(b.all.some(f => recvMsg(f).method === 'item/completed')).toBe(false)
      completeTranslation()
      const finished = await b.take(f => recvMsg(f).method === OUTGOING_TRANSLATION_METHOD)
      expect(recvMsg(finished)).toMatchObject({ params: { threadId, clientUserMessageId, startedAt: null,
        translation: { text: 'Check the login page.', language: 'English', model: 'test' } } })
      const frame = await b.take(f => recvMsg(f).method === 'item/completed')
      expect(Number(frame.seq)).toBeGreaterThan(Number(finished.seq))
      const item = { content: [{ type: 'text', text: 'Check the login page.' }], qingcodeTranslation: { original } }
      expect(recvMsg(frame)).toMatchObject({ params: { item } })
      b.send({ t: 'codex.send', msg: { id: 88, method: 'thread/turns/list', params: { threadId } } })
      const answer = { id: 'answer', text: 'Done.' }
      expect(recvMsg(await b.take(f => recvMsg(f).id === 88))).toMatchObject({ result: { data: [{ items: [item, answer] }] } })
      expect(calls).toEqual([original])
      const request = { threadId, turnId: 'translation-turn', itemId: answer.id, text: answer.text, agent: 'codex' }
      expect(await b.req('translation.reply', request)).toMatchObject({ accepted: true })
      for (const client of [a, b]) {
        const translated = await client.take(f => {
          const msg = recvMsg(f)
          return msg.method === REPLY_TRANSLATION_METHOD && isRecord(msg.params) && msg.params.status === 'ready'
        })
        expect(recvMsg(translated)).toMatchObject({ params: { threadId, itemId: 'answer', translation: '已完成。' } })
      }
      await a.req('translation.reply', request)
      expect(calls).toEqual([original, answer.text])
      expect(JSON.stringify(b.all)).not.toContain(apiKey)
      const log = fs.readFileSync(path.join(dir, 'run', 'daemon.log'), 'utf8')
      expect(log).not.toContain(original)
      expect(log).not.toContain(apiKey)
    } finally {
      completeTranslation()
      api.close()
      await a.req('server.shutdown').catch(() => undefined)
      a.close()
      b.close()
      await until(() => !alive(info.pid), 5_000).catch(() => null)
    }
  }, 30000)

  it.each([false, true])('Codex 定时会话等待用户审批并保留记录（继续已有对话=%s）', async (continuing) => {
    const scheduledState = path.join(root, `schedule-state-${continuing}`)
    const windows = process.platform === 'win32'
    const executable = path.join(root, `scheduled-codex-${continuing}${windows ? '.cmd' : ''}`)
    const quote = (value: string) => windows
      ? '"' + value.replace(/%/g, '%%') + '"'
      : "'" + value.replace(/'/g, "'\\''") + "'"
    const command = [process.execPath, fakeCodex, '--schedule-cwd', root].map(quote).join(' ')
    fs.writeFileSync(executable, windows ? '@echo off\r\n' + command + ' %*\r\n'
      : '#!/bin/sh\nexec ' + command + ' "$@"\n', { mode: 0o700 })

    const started = spawnSync(process.execPath, [bundle, 'ensure', '--state-dir', scheduledState], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    })
    expect(started.status).toBe(0)
    const info = JSON.parse(started.stdout) as { pid: number; token: string }
    const creator = new Bridge(bundle, scheduledState)
    let viewer: Bridge | undefined
    try {
      await creator.hello(info.token)
      const threadId = continuing ? 'existing-thread' : 'scheduled-thread'
      const task = await creator.req('schedule.upsert', {
        cwd: root, name: '检查报告', agent: 'codex', prompt: 'Run the test prompt', enabled: false,
        ...(continuing ? { threadId } : {}),
        cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' }, runtime: { codexPath: executable },
      })
      const params = { cwd: root, id: task.id }
      if (!continuing) {
        // 启用的重置卡任务保存后立即核对重置卡，假 Codex 的卡已进入过期前一分钟。
        const card = await creator.req('schedule.upsert', {
          cwd: root, name: '重置卡', agent: 'codex', kind: 'resetCredit', prompt: '', enabled: true,
          resetCreditAcknowledged: true, runtime: { codexPath: executable },
        })
        const cardRuns = { cwd: root, id: card.id }
        await until(async () => ((await creator.req('schedule.runs', cardRuns)) as unknown as unknown[]).length > 0)
        expect(await creator.req('schedule.runs', cardRuns)).toMatchObject([
          { status: 'succeeded', reason: 'resetCreditRedeemed', kind: 'resetCredit' },
        ])
        await creator.req('schedule.delete', cardRuns)
      }
      const run = await creator.req('schedule.runNow', params)
      expect(run.runId).toBeTypeOf('string')
      creator.close()

      viewer = new Bridge(bundle, scheduledState)
      const client = viewer
      await client.hello(info.token)
      await until(async () => {
        const runs = await client.req('schedule.runs', params) as unknown as Array<{ status: string }>
        return runs[0]?.status === 'waiting'
      })
      await expect(client.req('server.shutdown', { whenIdle: true })).rejects.toThrow('有进行中的')
      await client.req('codex.open', { codexPath: executable })
      await client.req('codex.attach', { sinceSeq: 0 })
      await client.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 'scheduled-approval')
      await expect(client.req('thread.later.set', { agent: 'codex', threadId, at: Date.now() + 60000 }))
        .rejects.toThrow('请先处理对话中的待办事项')
      if (continuing) {
        const text = 'synthetic private turn text'
        client.send({ t: 'codex.send', msg: { id: 99, method: 'turn/start',
          params: { threadId, input: [{ type: 'text', text }] } } })
        const conflict = await client.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).id === 99)
        expect(recvMsg(conflict)).toMatchObject({ error: { code: -32020 } })
        const log = fs.readFileSync(path.join(scheduledState, 'run', 'daemon.log'), 'utf8')
        expect(log).toContain(`turn.received agent=codex method=turn/start request=${logId(99)} thread=${logId(threadId)} transport=ipc`)
        expect(log).not.toContain(text)
      }
      client.send({ t: 'codex.send', msg: { id: 'scheduled-approval', result: { decision: 'decline' } } })
      await client.take((frame) => frame.t === 'codex.recv' && recvMsg(frame).method === 'turn/completed')
      expect(await client.req('schedule.runs', params)).toMatchObject([
        { id: run.runId, agent: 'codex', threadId, status: 'succeeded' },
      ])
    } finally {
      creator.close()
      if (viewer) {
        await viewer.req('server.shutdown').catch(() => undefined)
        viewer.close()
      }
      await until(() => !alive(info.pid), 1000).catch(() => undefined)
      if (alive(info.pid)) process.kill(info.pid)
    }
  }, 30_000)

  it('daemon 被强行结束后，未完成的对话进入待处理并在历史中标为中断', async () => {
    const crashState = path.join(root, 'crash-state')
    const start = () => {
      const result = spawnSync(process.execPath, [bundle, 'ensure', '--state-dir', crashState],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true })
      expect(result.stderr).toBe('')
      return JSON.parse(result.stdout.trim()) as { pid: number; token: string }
    }
    const turnStart = { t: 'codex.send', msg: { id: 1, method: 'turn/start', params: { threadId: 'crash-thread', input: [] } } }
    const connect = async (accessToken: string) => {
      const bridge = new Bridge(bundle, crashState)
      expect((await bridge.hello(accessToken)).t).toBe('welcome')
      await bridge.req('codex.open', { codexPath })
      await bridge.req('codex.attach', { sinceSeq: 0 })
      return bridge
    }
    let info = start()
    try {
      const first = await connect(info.token)
      first.send(turnStart)
      await first.take((frame) => recvMsg(frame).method === 'turn/started')
      process.kill(info.pid, 'SIGKILL')
      await until(() => !alive(info.pid))
      first.close()

      info = start()
      const second = await connect(info.token)
      expect(await second.req('thread.attention.list')).toMatchObject({
        threads: [{ agent: 'codex', threadId: 'crash-thread', failed: true, interrupted: true }],
      })
      expect(await second.req('thread.unread.list')).toMatchObject({ threads: [{ threadId: 'crash-thread' }] })
      second.send({ t: 'codex.send', msg: { id: 2, method: 'thread/turns/list', params: { threadId: 'crash-thread' } } })
      expect(recvMsg(await second.take((frame) => recvMsg(frame).id === 2)))
        .toMatchObject({ result: { data: [{ status: 'interrupted', error: { message: UNFINISHED_TURN_MESSAGE } }] } })

      // 用户主动停止后再退出，不再提示。
      second.send(turnStart)
      await second.take((frame) => recvMsg(frame).method === 'turn/started')
      second.send({ t: 'codex.send', msg: { id: 3, method: 'turn/interrupt', params: { threadId: 'crash-thread', turnId: 'crash-turn' } } })
      await second.req('ping')
      process.kill(info.pid, 'SIGKILL')
      await until(() => !alive(info.pid))
      second.close()
      expect(JSON.parse(fs.readFileSync(path.join(crashState, 'unfinished-turns.json'), 'utf8'))).toEqual([])
    } finally {
      if (alive(info.pid)) process.kill(info.pid, 'SIGKILL')
    }
  }, 60_000)

  it('token 错 / protocol 不符 / 第二个 daemon 自动退出 / server.shutdown', async () => {
    const badToken = new Bridge(bundle, stateDir)
    expect(await badToken.hello('b'.repeat(64))).toMatchObject({ t: 'error', code: 'auth' })
    badToken.close()

    const badProtocol = new Bridge(bundle, stateDir)
    expect(await badProtocol.hello(token, 0)).toMatchObject({ t: 'error', code: 'protocol' })
    badProtocol.close()

    // 协议按范围协商：更新的客户端得到双方都支持的最高协议号。
    const newerProtocol = new Bridge(bundle, stateDir)
    expect(await newerProtocol.hello(token, PROTOCOL_VERSION + 1)).toMatchObject({ t: 'welcome', protocol: PROTOCOL_VERSION })
    newerProtocol.close()

    const second = spawnSync(
      process.execPath,
      [bundle, 'daemon', '--state-dir', stateDir],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    )
    expect(second.status).toBe(0)

    // 旧版客户端不能把较新的 daemon 降级，否则多台电脑会来回替换。
    const older = new Bridge(bundle, stateDir)
    expect((await older.hello(token, PROTOCOL_VERSION, 8000, '0.0.0')).t).toBe('welcome')
    await expect(older.req('server.shutdown')).rejects.toThrow('已拒绝降级')
    expect(await older.req('ping')).toMatchObject({ serverVersion: '0.0.1' })

    const bridge = new Bridge(bundle, stateDir)
    expect((await bridge.hello(token)).t).toBe('welcome')
    expect(await bridge.req('server.shutdown')).toEqual({})
    // 其他连接在断开前收到原因；请求方已收到 res，不再重复通知。
    expect(await older.take((frame) => frame.t === 'error')).toMatchObject({
      code: 'server_restart', message: '目标机 Server 正在重启',
    })
    await until(() => !alive(daemonPid), 5_000)
    expect(bridge.all.some((frame) => frame.t === 'error')).toBe(false)
    older.close()
    bridge.close()
  }, 60_000)
})
