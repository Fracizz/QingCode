import { describe, expect, it, vi } from 'vitest'
import type { TerminalChatState } from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import * as rpc from '../workspace/serverCall'
import * as terminalLists from './agentTerminals'
import { shouldRunTerminalQueue, startTerminalQueueRunner, terminalQueueRunnerDone } from './terminalQueueRunner'

const summary = { sessionId: 's', items: 2, scheduled: true }
const state = (patch: Partial<TerminalChatState>): TerminalChatState => ({
  items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
  error: null, notice: null, ...patch,
})

describe('Claude 终端排队消息的电脑后台代发', () => {
  it('仅在有已绑定原轮的待发消息且本窗口没有该会话的聊天时接手', () => {
    expect(shouldRunTerminalQueue(summary, undefined, undefined)).toBe(true)
    expect(shouldRunTerminalQueue({ ...summary, scheduled: false }, undefined, undefined)).toBe(false)
    expect(shouldRunTerminalQueue({ ...summary, items: 0 }, undefined, undefined)).toBe(false)
    expect(shouldRunTerminalQueue(summary, new Set(['s']), undefined)).toBe(false)
    expect(shouldRunTerminalQueue(summary, new Set(['other']), undefined)).toBe(true)
    expect(shouldRunTerminalQueue(summary, undefined, { sessionId: 's' })).toBe(false)
    expect(shouldRunTerminalQueue(undefined, undefined, undefined)).toBe(false)
  })

  it('队列发完、暂停、待核对或读取失败时退出，发送中和首次回读前保持', () => {
    const queued = { queueVersion: 'v', queueItems: [{ text: '下一条', images: [] }] }
    expect(terminalQueueRunnerDone(state({ loading: true }))).toBe(false)
    expect(terminalQueueRunnerDone(state({}))).toBe(false)
    expect(terminalQueueRunnerDone(state(queued))).toBe(false)
    expect(terminalQueueRunnerDone(state({ ...queued, sending: true, queueItems: [] }))).toBe(false)
    expect(terminalQueueRunnerDone(state({ queueVersion: 'v', queueItems: [] }))).toBe(true)
    expect(terminalQueueRunnerDone(state({ ...queued, queuePaused: true }))).toBe(true)
    expect(terminalQueueRunnerDone(state({ ...queued, queueUnverified: true }))).toBe(true)
    expect(terminalQueueRunnerDone(state({ ...queued, queueBusy: true, queueUnverified: true }))).toBe(false)
    expect(terminalQueueRunnerDone(state({ error: '读取终端聊天失败，正在重试。' }))).toBe(true)
  })
})

describe('接手时机', () => {
  it.each(['旧列表', '旧错误'])('重连后忽略迟到的%s，不重复接管', async (reply) => {
    const old = Promise.withResolvers<{ terminals: TermInfo[] }>()
    const list = vi.spyOn(terminalLists, 'listTerminals').mockReturnValueOnce(old.promise).mockResolvedValue({ terminals: [] })
    const call = vi.spyOn(rpc, 'serverCall').mockImplementation(() => new Promise<never>(() => {}))
    let ready = true
    let sync = () => {}
    const stop = startTerminalQueueRunner(() => ready ? ['host'] : [], (listener) => {
      sync = listener
      return () => {}
    })
    try {
      ready = false
      sync()
      ready = true
      sync()
      if (reply === '旧列表') old.resolve({ terminals: [{ termId: 'old', chatQueue: summary } as TermInfo] })
      else old.reject(new Error('offline'))
      await old.promise.catch(() => {})
      sync()
      expect(list).toHaveBeenCalledTimes(2)
      expect(call).not.toHaveBeenCalled()
    } finally {
      stop()
      list.mockRestore()
      call.mockRestore()
    }
  })

  it('聊天面板卸载后接手：已挂载的终端画面直接借用，否则以不显示的终端接回', async () => {
    vi.resetModules()
    const calls: Array<{ method: string; params: unknown }> = []
    const listeners = new Map<string, (targetId: string, payload: unknown) => void>()
    vi.doMock('../../lib/backend', () => ({
      call: vi.fn(async (_name: string, req: { method: string; params: unknown }) => {
        calls.push(req)
        return req.method === 'term.chatRead' ? { entries: [], writable: false, revision: '0' } : {}
      }),
      on: vi.fn(() => () => undefined),
    }))
    vi.doMock('../workspace/serverCall', () => ({
      onServerEvt: (name: string, listener: (targetId: string, payload: unknown) => void) => {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      serverCall: vi.fn(async (_targetId: string, method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === 'term.list') return { terminals: [] }
        return new Promise(() => undefined)
      }),
    }))
    const runner = await import('./terminalQueueRunner')
    const stop = runner.startTerminalQueueRunner(() => ['t'], () => () => undefined)
    await Promise.resolve()
    const release = runner.registerTerminalChat('t', 'term', 's')
    listeners.get('term.activity')?.('t', { termId: 'term', busy: true, chatQueue: summary })
    expect(calls.map(({ method }) => method)).toEqual(['term.list'])

    const screen = { screen: () => null, screenSeq: () => 0, subscribeScreen: () => () => undefined }
    const releaseScreen = runner.registerTerminalScreen('t', 'term', screen)
    release()
    await Promise.resolve()
    // 借用已挂载终端的画面，只读聊天，不在同一连接上再次接回。
    await vi.waitFor(() => expect(calls.map(({ method }) => method)).toContain('term.chatRead'))
    expect(calls.map(({ method }) => method)).not.toContain('term.attach')

    releaseScreen()
    await Promise.resolve()
    await vi.waitFor(() => expect(calls.map(({ method }) => method)).toContain('term.attach'))
    stop()
    expect(calls.map(({ method }) => method)).toContain('term.detach')
    vi.doUnmock('../../lib/backend')
    vi.doUnmock('../workspace/serverCall')
  })
})
