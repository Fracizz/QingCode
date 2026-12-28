import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HistoryPageCache } from '../historyPages'
import { HistoryMessageCache } from '../historyMessages'
import { readPiThread } from './history'
import { emptyMapState } from './items'
import {
  PiRpcProcess,
  classifyRecord,
  type PiProcessLike,
  type PiRpcSpawnSpec,
} from './rpc'

describe('JSONL 分帧（严格 LF）', () => {
  it('按 LF 切分、去掉 CR、保留末尾未换行的一段', () => {
    const { rpc, child, logs } = makeHarness()
    const records: Record<string, unknown>[] = []
    rpc.start()
    rpc.onEvent((record) => records.push(record))
    child.emitStdout('{"a":1}\r\n\n{"b":2}\n{"c":3')
    expect(records).toEqual([{ a: 1 }, { b: 2 }])
    child.emitStdout('}\n')
    expect(records.at(-1)).toEqual({ c: 3 })
    expect(logs).toEqual([])
    rpc.close()
  })

  it('UTF-8 可以跨分片，U+2028/U+2029 不作为记录边界', () => {
    const { rpc, child } = makeHarness()
    const records: Record<string, unknown>[] = []
    rpc.start()
    rpc.onEvent((record) => records.push(record))
    const record = { text: '第一行\u2028第二行\u2029结束' }
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
    for (const byte of bytes) child.emitStdout(Buffer.from([byte]))
    expect(records).toEqual([record])
    rpc.close()
  })

  it('非 JSON 行与非对象 JSON 只计数，不影响其它记录', () => {
    const { rpc, child, logs } = makeHarness()
    const records: Record<string, unknown>[] = []
    rpc.start()
    rpc.onEvent((record) => records.push(record))
    child.emitStdout('oops\n[1,2]\n{"ok":true}\n')
    expect(records).toEqual([{ ok: true }])
    expect(logs).toHaveLength(2)
    rpc.close()
  })
})

describe('记录分类', () => {
  it('响应 / 扩展 UI / 会话事件分流', () => {
    expect(classifyRecord({ type: 'response', id: 'x', success: true })).toBe('response')
    expect(classifyRecord({ type: 'extension_ui_request', id: 'y' })).toBe('extension_ui')
    expect(classifyRecord({ type: 'extension_ui_response', id: 'y' })).toBe('extension_ui')
    expect(classifyRecord({ type: 'message_update' })).toBe('event')
    expect(classifyRecord(null)).toBe('event')
  })
})

class FakeProcess {
  readonly written: string[] = []
  ended = false
  killed = false
  pid: number | undefined = 4242
  private stdoutCb: ((chunk: Buffer | string) => void) | null = null
  private errorCb: ((err: Error) => void) | null = null
  private exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null

  readonly stdin = {
    write: (chunk: string) => {
      this.written.push(chunk)
      return true
    },
    end: () => {
      this.ended = true
    },
  }
  readonly stdout = {
    on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
      this.stdoutCb = cb
    },
  }
  readonly stderr = {
    on: (_event: 'data', _cb: (chunk: Buffer | string) => void) => {},
  }

  on(
    event: 'error' | 'exit',
    cb: ((err: Error) => void) | ((code: number | null, signal: NodeJS.Signals | null) => void),
  ): void {
    if (event === 'error') this.errorCb = cb as (err: Error) => void
    else this.exitCb = cb as (code: number | null, signal: NodeJS.Signals | null) => void
  }

  kill(): void {
    this.killed = true
  }

  emitStdout(chunk: string | Buffer): void {
    this.stdoutCb?.(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }

  emitExit(code: number | null = 0): void {
    this.exitCb?.(code, null)
  }

  emitError(err: Error): void {
    this.errorCb?.(err)
  }

  asProcess(): PiProcessLike {
    return this as unknown as PiProcessLike
  }
}

function makeHarness() {
  const child = new FakeProcess()
  const specs: PiRpcSpawnSpec[] = []
  const logs: string[] = []
  const rpc = new PiRpcProcess({
    command: { command: '/opt/pi', args: [], shell: false },
    cwd: '/work',
    log: (message) => logs.push(message),
    extraArgs: ['--no-session'],
    spawnProcess: (spec) => {
      specs.push(spec)
      return child.asProcess()
    },
    commandTimeoutMs: 50,
  })
  return { rpc, child, specs, logs }
}

describe('PiRpcProcess', () => {
  it('spawn 只加 --mode rpc 与会话参数，原样继承环境', () => {
    const { rpc, specs } = makeHarness()
    rpc.start()
    const spec = specs[0]
    expect(spec?.command).toBe('/opt/pi')
    expect(spec?.args).toEqual(['--mode', 'rpc', '--no-session'])
    expect(spec?.cwd).toBe('/work')
    expect(spec?.shell).toBe(false)
    expect(spec?.env.PATH).toBe(process.env.PATH)
    rpc.close()
  })

  it('命令响应按 id 关联，会话事件分流，扩展 UI 不代答', async () => {
    const { rpc, child } = makeHarness()
    rpc.start()
    const events: Record<string, unknown>[] = []
    rpc.onEvent((record) => events.push(record))
    const promise = rpc.command('get_state')
    const sent = JSON.parse(child.written[0] ?? '{}') as { id: string; type: string }
    const editor = { type: 'extension_ui_request', id: 'edit', method: 'set_editor_text', text: '继续跑测试' }
    const notice = { type: 'extension_ui_request', id: 'notice', method: 'notify', message: 'MCP 暂不可用', notifyType: 'warning' }
    expect(sent.type).toBe('get_state')
    child.emitStdout(
      `${JSON.stringify({ type: 'turn_start' })}\n` +
        `${JSON.stringify({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm' })}\n` +
        `${JSON.stringify(editor)}\n` +
        `${JSON.stringify(notice)}\n` +
        `${JSON.stringify({ type: 'response', id: 'other', command: 'get_state', success: true })}\n` +
        `${JSON.stringify({ type: 'response', id: sent.id, command: 'get_state', success: true, data: { sessionId: 's1' } })}\n`,
    )
    const response = await promise
    expect(response.data).toEqual({ sessionId: 's1' })
    expect(events).toEqual([{ type: 'turn_start' }, editor, notice])
    expect(child.written).toHaveLength(1)
    rpc.close()
  })

  it('进程退出拒绝未完成命令并通知监听者；close 先关 stdin', async () => {
    const { rpc, child, logs } = makeHarness()
    rpc.start()
    const exits: number[] = []
    rpc.onExit((info) => exits.push(info.code ?? -1))
    const pending = rpc.command('prompt', { message: 'x' })
    child.emitExit(3)
    await expect(pending).rejects.toThrow(/退出/)
    expect(exits).toEqual([3])
    expect(rpc.running).toBe(false)
    expect(logs.join('\n')).not.toContain('message')
    rpc.close()
    expect(child.ended).toBe(true)
  })

  it.each([true, false])('停止先等待 stdin EOF 收尾，超时才向进程发送强制信号（正常退出 %s）', async (graceful) => {
    const { rpc, child } = makeHarness()
    // 使用假进程，禁止调用真实的 Windows taskkill。
    child.pid = undefined
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => child.emitExit(null))
    vi.useFakeTimers()
    try {
      rpc.start()
      const stopping = rpc.forceClose(1_000)
      expect(child.ended).toBe(true)
      expect(kill).not.toHaveBeenCalled()
      if (graceful) child.emitExit()
      else await vi.advanceTimersByTimeAsync(1_000)
      await stopping
      expect(kill).toHaveBeenCalledTimes(graceful ? 0 : 1)
      expect(rpc.running).toBe(false)
    } finally {
      vi.useRealTimers()
      rpc.close()
    }
  })

  it('stdout 出现非 JSON 行只记日志，不解析 stderr 为协议数据', () => {
    const { rpc, child, logs } = makeHarness()
    rpc.start()
    child.emitStdout('not-json\n')
    expect(logs.some((line) => line.includes('非 JSON'))).toBe(true)
    rpc.close()
  })

  it('超过传输帧上限的原生历史仍可分两次读取到有界页面', async () => {
    const { rpc, child, logs } = makeHarness()
    rpc.start()
    const threadId = 'session'
    const meta = { id: threadId, cwd: '/work' }
    const session = { meta, turnId: null, userItemIds: new Map(), state: emptyMapState() }
    const pages = new HistoryPageCache()
    const context = { ensureRpc: async () => rpc, pages, messages: new HistoryMessageCache(), reportContextUsage: () => {}, touch: () => {} }
    const params = { itemsView: 'full', limit: 2 }
    const firstRequest = readPiThread('thread/turns/list', params, threadId, meta, session, context)
    // 读历史前要先核对会话文件版本，命令不是同一微任务里写出的。
    for (let wait = 0; wait < 500 && child.written.length === 0; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    const { id } = JSON.parse(child.written[0]!) as { id: string }
    // 把 id 放在 data 后面，确保大响应兼容合法的 JSON 字段顺序。
    child.emitStdout('{"type":"response","success":true,"data":{"messages":[')
    const text = Buffer.alloc(64 * 1024, 'x')
    for (let turn = 0; turn < 18; turn++) {
      child.emitStdout(`{"role":"user","content":"question ${turn}"},` +
        '{"role":"assistant","content":[{"type":"text","text":"')
      for (let part = 0; part < 16; part++) child.emitStdout(text)
      child.emitStdout('"}]},')
    }
    child.emitStdout(`{"role":"user","content":"latest"}]} ,"id":"${id}"}\n`)
    const first = await firstRequest
    expect(first).toMatchObject({ data: [{ id: 'turn-session-36' }], nextCursor: expect.any(String) })
    const older = await readPiThread('thread/turns/list', { ...params, cursor: first.nextCursor }, threadId, meta, session, context)
    expect(older).toMatchObject({ data: [{ id: 'turn-session-34' }], nextCursor: expect.any(String) })
    expect(child.written).toHaveLength(1)
    expect(logs).toEqual([])
    pages.clear()
    rpc.close()
  })

  it('会话文件未变化时不再向 pi 重读消息，文件变化后重新读取', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qn-pi-history-cache-'))
    const sessionFile = path.join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{"a":1}\n')
    const { rpc, child, logs } = makeHarness()
    rpc.start()
    const threadId = 'session'
    const meta = { id: threadId, cwd: '/work', sessionFile }
    const session = { meta, turnId: null, userItemIds: new Map(), state: emptyMapState() }
    const context = {
      ensureRpc: async () => rpc,
      pages: new HistoryPageCache(),
      messages: new HistoryMessageCache(),
      reportContextUsage: () => {},
      touch: () => {},
    }
    const params = { includeTurns: true }
    const reply = async (index: number) => {
      // 读历史前要先 stat 会话文件，命令不是同一微任务里写出的。
      for (let wait = 0; wait < 500 && child.written.length <= index; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      const { id } = JSON.parse(child.written[index]!) as { id: string }
      child.emitStdout(`{"type":"response","success":true,"data":{"messages":[` +
        `{"role":"user","content":"问题"},{"role":"assistant","content":[{"type":"text","text":"回答"}]}` +
        `]},"id":"${id}"}\n`)
    }
    try {
      const first = readPiThread('thread/read', params, threadId, meta, session, context)
      await reply(0)
      expect(await first).toMatchObject({ thread: { turns: [{ status: 'completed' }] } })
      expect(child.written).toHaveLength(1)

      expect(await readPiThread('thread/read', params, threadId, meta, session, context))
        .toMatchObject({ thread: { turns: [{ status: 'completed' }] } })
      expect(child.written).toHaveLength(1)

      // 回复已完整写出，即使有意外退出记录也不改成中断。
      expect(await readPiThread('thread/read', params, threadId, meta, session, { ...context, lost: () => true }))
        .toMatchObject({ thread: { turns: [{ status: 'completed' }] } })

      writeFileSync(sessionFile, '{"a":1}\n{"b":2}\n')
      const changed = readPiThread('thread/read', params, threadId, meta, session, context)
      await reply(1)
      await changed
      expect(child.written).toHaveLength(2)
      expect(logs).toEqual([])
    } finally {
      rpc.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('超出历史硬上限时立即拒绝对应请求，跳过剩余字节并继续接收响应', async () => {
    const { rpc, child, logs } = makeHarness()
    rpc.start()
    const history = rpc.command('get_messages')
    const status = rpc.command('get_state')
    const ids = child.written.map((record) => (JSON.parse(record) as { id: string }).id)
    const failure = expect(history).rejects.toThrow('对话数据超过传输大小上限')
    child.emitStdout(`{"id":"${ids[0]}","type":"response","data":{"messages":["`)
    const chunk = Buffer.alloc(1024 * 1024, 'x')
    for (let part = 0; part < 64; part++) child.emitStdout(chunk)
    await failure
    child.emitStdout(`oversized tail"]}}\n{"id":"${ids[1]}","type":"response","success":true}\n`)
    await expect(status).resolves.toMatchObject({ success: true })
    expect(logs).toHaveLength(1)
    rpc.close()
  })
})
