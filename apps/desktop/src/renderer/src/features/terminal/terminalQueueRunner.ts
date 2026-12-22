import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import { createTerminalChat, terminalChatScreen, type TerminalChatController, type TerminalChatRpc, type TerminalChatState } from '@qn/codex-client'
import type { TermActivityEvt, TermChatQueueSummary, TermDataEvt, TermExitEvt, TermOutputChunk, TermResizedEvt, TerminalQueueSnapshot } from '@qn/protocol'
import { call, on } from '../../lib/backend'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import { listTerminals } from './agentTerminals'
import { terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'
import { planTerminalReplay } from './terminalModel'

/**
 * 与主聊的发送队列一致：Claude 终端聊天的排队消息在原轮结束时自动发出，不要求聊天正在显示。
 * 聊天面板挂载时由面板自己的控制器后台代发；面板卸载（切换对话、项目）或消息由手机排入时，
 * 这里在电脑上接手：借用已挂载终端的画面，或以不显示的 xterm 接回终端读屏，队列发完或需要用户处理即退出。
 */

export type TerminalScreenSource = {
  screen: () => string[] | null
  screenSeq: () => number
  subscribeScreen: (listener: () => void) => () => void
}

const key = (targetId: string, termId: string) => `${targetId}\n${termId}`

/** 本窗口里各终端已挂载的画面与聊天控制器。终端连接按目标共用，代发不能重复接回或替别人断开。 */
const screens = new Map<string, TerminalScreenSource>()
const chats = new Map<string, Set<string>>()
const runners = new Map<string, QueueRunner>()
/** 各目标最近一次读到的队列摘要，面板卸载时据此决定是否接手。 */
const summaries = new Map<string, TermChatQueueSummary>()
// 同一目标断线重连后，旧连接的队列摘要和失败回执都不能覆盖本次接管。
const listed = new Map<string, symbol>()

type QueueRunner = { sessionId: string; dispose: () => void }

/** 是否需要由电脑接手：有已绑定原轮的待发消息，且本窗口没有该会话的聊天控制器。 */
export function shouldRunTerminalQueue(summary: TermChatQueueSummary | undefined, chatSessions: ReadonlySet<string> | undefined,
  running: { sessionId: string } | undefined) {
  if (!summary?.scheduled || summary.items <= 0) return false
  if (chatSessions?.has(summary.sessionId)) return false
  return running?.sessionId !== summary.sessionId
}

/** 队列已发完，或暂停、待核对、出错需要用户处理时退出。 */
export function terminalQueueRunnerDone(state: TerminalChatState) {
  if (state.sending || state.queueBusy) return false
  // 读不到终端聊天时先退出，下一次「可代发」活动通知再接手。
  if (state.error && !state.loading) return true
  if (state.loading || state.queueVersion === undefined) return false
  return !state.queueItems?.length || !!state.queuePaused || !!state.queueUnverified || !!state.queueError
}

function evaluate(targetId: string, termId: string) {
  const id = key(targetId, termId)
  const summary = summaries.get(id)
  const running = runners.get(id)
  if (running && (!summary || summary.sessionId !== running.sessionId || chats.get(id)?.has(running.sessionId))) {
    runners.delete(id)
    running.dispose()
  }
  if (!shouldRunTerminalQueue(summary, chats.get(id), runners.get(id))) return
  runners.set(id, startRunner(targetId, termId, summary!.sessionId))
}

// 面板卸载会先发出 term.detach，等这一轮同步代码结束后再接回，保证请求顺序。
function evaluateLater(targetId: string, termId: string) {
  queueMicrotask(() => evaluate(targetId, termId))
}

function restartRunner(targetId: string, termId: string) {
  const id = key(targetId, termId)
  const running = runners.get(id)
  if (!running) return
  runners.delete(id)
  running.dispose()
  evaluateLater(targetId, termId)
}

/** TerminalView 挂载期间登记画面；代发改为借用它，不再另行接回。 */
export function registerTerminalScreen(targetId: string, termId: string, source: TerminalScreenSource) {
  const id = key(targetId, termId)
  screens.set(id, source)
  restartRunner(targetId, termId)
  return () => {
    if (screens.get(id) !== source) return
    screens.delete(id)
    restartRunner(targetId, termId)
  }
}

/** 聊天面板挂载期间由它自己的控制器代发；卸载后若仍有待发消息由这里接手。 */
export function registerTerminalChat(targetId: string, termId: string, sessionId: string) {
  const id = key(targetId, termId)
  const sessions = chats.get(id) ?? new Set<string>()
  chats.set(id, sessions)
  sessions.add(sessionId)
  evaluate(targetId, termId)
  return () => {
    sessions.delete(sessionId)
    if (!sessions.size && chats.get(id) === sessions) chats.delete(id)
    evaluateLater(targetId, termId)
  }
}

/** 面板读到的队列也记一份摘要：面板卸载时无需等下一次活动通知。 */
export function noteTerminalQueue(targetId: string, termId: string, sessionId: string, state: TerminalChatState) {
  const id = key(targetId, termId)
  const items = state.queueItems?.length ?? 0
  if (state.queueVersion === undefined) return
  if (!items) {
    if (summaries.get(id)?.sessionId === sessionId) summaries.delete(id)
    return
  }
  summaries.set(id, { sessionId, items, scheduled: !state.queuePaused && !state.queueUnverified })
}

function rememberSummary(targetId: string, termId: string, summary: TermChatQueueSummary | undefined) {
  const id = key(targetId, termId)
  if (summary) summaries.set(id, summary)
  else summaries.delete(id)
  evaluate(targetId, termId)
}

function startRunner(targetId: string, termId: string, sessionId: string): QueueRunner {
  const borrowed = screens.get(key(targetId, termId))
  const headless = borrowed ? undefined : headlessScreen(targetId, termId)
  const source = borrowed ?? headless!
  let chat: TerminalChatController | undefined
  let disposed = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    const id = key(targetId, termId)
    if (runners.get(id)?.dispose !== dispose) return
    runners.delete(id)
    dispose()
  }
  const rpc: TerminalChatRpc = {
    screenSeq: source.screenSeq,
    subscribeScreen: source.subscribeScreen,
    subscribe: (receive) => on('server.evt', (event) => {
      if (event.targetId === targetId && event.name.startsWith('term.')) receive(event.name, event.payload)
    }),
    queue: (params) => call('server.req', { targetId, method: 'term.chatQueue', params }) as Promise<TerminalQueueSnapshot>,
    queueDelivered: (images) => {
      useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, sessionId), images.map((path) => ({ path })))
    },
    read: (params) => call('server.req', { targetId, method: 'term.chatRead', params }) as ReturnType<TerminalChatRpc['read']>,
    input: (params) => call('server.req', { targetId, method: 'term.chatInput', params }) as ReturnType<TerminalChatRpc['input']>,
  }
  const start = () => {
    if (disposed) return
    chat = createTerminalChat(rpc, source.screen, (state) => {
      if (disposed) return
      clearTimeout(idleTimer)
      // 状态会在同一轮回读里连续更新，稍等确认已稳定再退出。
      if (terminalQueueRunnerDone(state)) idleTimer = setTimeout(stop, 1500)
    }, { termId, sessionId })
    chat.setVisible?.(false, true)
    chat.start()
  }
  if (headless) headless.ready.then(start, stop)
  else start()
  // 原轮迟迟不结束时也不必常驻：退出后由下一次「可代发」活动通知重新接手。
  const lifetime = setTimeout(stop, 30 * 60_000)
  function dispose() {
    if (disposed) return
    disposed = true
    clearTimeout(idleTimer)
    clearTimeout(lifetime)
    chat?.dispose()
    headless?.dispose(!screens.has(key(targetId, termId)))
  }
  return { sessionId, dispose }
}

/** 不挂到页面的 xterm 只负责解析输出供读屏，不把查询应答写回终端。 */
function headlessScreen(targetId: string, termId: string) {
  const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 0, disableStdin: true })
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  let lastSeq = 0
  let renderedSeq = 0
  let attached = false
  let closed = false
  let listener: (() => void) | undefined
  let pending: TermOutputChunk[] | null = []
  const rawBytes = (data: string) => Uint8Array.from(data, (character) => character.charCodeAt(0))
  const parsed = (seq: number) => {
    if (closed) return
    renderedSeq = seq
    if (attached && renderedSeq === lastSeq) listener?.()
  }
  const write = (chunk: TermOutputChunk) => {
    if (chunk.seq <= lastSeq) return
    lastSeq = chunk.seq
    terminal.write(rawBytes(atob(chunk.data)), () => parsed(chunk.seq))
  }
  const resize = (cols: number, rows: number) => {
    if (cols > 0 && rows > 0 && (cols !== terminal.cols || rows !== terminal.rows)) terminal.resize(cols, rows)
  }
  const matches = (eventTargetId: string, payload: { termId: string }) => eventTargetId === targetId && payload.termId === termId
  const off = [
    onServerEvt<TermDataEvt>('term.data', (eventTargetId, chunk) => {
      if (!matches(eventTargetId, chunk)) return
      if (pending) pending.push(chunk)
      else write(chunk)
    }),
    onServerEvt<TermResizedEvt>('term.resized', (eventTargetId, size) => {
      if (matches(eventTargetId, size) && !pending) resize(size.cols, size.rows)
    }),
    onServerEvt<TermExitEvt>('term.exit', (eventTargetId, exit) => {
      if (matches(eventTargetId, exit)) attached = false
    }),
  ]
  const ready = serverCall(targetId, 'term.attach', { termId, sinceSeq: 0 }).then((result) => {
    if (closed) throw new Error('closed')
    if (!result.alive || result.exit) throw new Error('exited')
    const replay = planTerminalReplay(0, result, pending ?? [])
    pending = null
    lastSeq = replay.baseSeq
    if (replay.snapshot) {
      resize(replay.snapshot.cols, replay.snapshot.rows)
      terminal.write(rawBytes(atob(replay.snapshot.data)))
    }
    resize(result.cols, result.rows)
    for (const chunk of replay.chunks) write(chunk)
    return new Promise<void>((resolve) => terminal.write('', () => {
      attached = true
      parsed(lastSeq)
      resolve()
    }))
  })
  return {
    ready,
    screen: () => !closed && attached && renderedSeq === lastSeq ? terminalChatScreen(terminal.buffer.active, terminal.rows) : null,
    screenSeq: () => renderedSeq,
    subscribeScreen: (next: () => void) => {
      listener = next
      return () => { if (listener === next) listener = undefined }
    },
    dispose(detach: boolean) {
      if (closed) return
      closed = true
      for (const stop of off) stop()
      terminal.dispose()
      // 同一连接上的订阅是共用的：只有本窗口没有挂载这个终端时才断开。
      if (detach) void serverCall(targetId, 'term.detach', { termId }).catch(() => undefined)
    },
  }
}

function forgetTarget(targetId: string) {
  listed.delete(targetId)
  const prefix = `${targetId}\n`
  for (const [id, runner] of [...runners]) {
    if (!id.startsWith(prefix)) continue
    runners.delete(id)
    runner.dispose()
  }
  for (const id of [...summaries.keys()]) if (id.startsWith(prefix)) summaries.delete(id)
}

/**
 * 目标就绪后读一次终端列表：成为活动通知的接收方，并接手已有的待发队列。
 * 返回停止函数，供 App 在卸载时清理。
 */
export function startTerminalQueueRunner(readyTargets: () => readonly string[], subscribeTargets: (listener: () => void) => () => void) {
  const stopActivity = onServerEvt<TermActivityEvt>('term.activity', (targetId, event) => {
    if (!readyTargets().includes(targetId)) return
    // 旧服务不带摘要：不接手，保持原有行为。
    const known = summaries.get(key(targetId, event.termId))
    if (!event.chatQueue && !known) return
    rememberSummary(targetId, event.termId, event.chatQueue)
  })
  const sync = () => {
    const ready = new Set(readyTargets())
    for (const targetId of listed.keys()) if (!ready.has(targetId)) forgetTarget(targetId)
    for (const targetId of ready) {
      if (listed.has(targetId)) continue
      const attempt = Symbol()
      listed.set(targetId, attempt)
      void listTerminals(targetId).then(({ terminals }) => {
        if (listed.get(targetId) !== attempt) return
        for (const info of terminals) if (info.chatQueue) rememberSummary(targetId, info.termId, info.chatQueue)
      }).catch(() => {
        // 旧版服务或连接中断：下次就绪时再试。
        if (listed.get(targetId) === attempt) listed.delete(targetId)
      })
    }
  }
  sync()
  const stopTargets = subscribeTargets(sync)
  return () => {
    stopActivity()
    stopTargets()
    for (const targetId of listed.keys()) forgetTarget(targetId)
  }
}
