import { isTerminalChatCommand } from '../../protocol/src/terminalChat'
import { t } from '../../protocol/src/i18n'
import type {
  TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult,
} from '../../protocol/src/terminalChat'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ItemView } from './conversationState'
import { terminalTranscriptItems } from './terminalTranscript'

export type TerminalChatRpc = {
  read(params: TerminalChatReadParams): Promise<TerminalChatReadResult>
  input(params: TerminalChatInputParams): Promise<TerminalChatInputResult>
}
export type TerminalChatState = {
  model?: string
  modelIds?: boolean
  items: ItemView[]
  loading: boolean
  hasEarlier: boolean
  sending: boolean
  working: boolean
  blocked: boolean
  writable: boolean
  error: string | null
  notice: string | null
}
export type TerminalChatController = {
  start(): void
  setVisible?(visible: boolean): void
  dispose(): void
  send(text: string, images?: string[]): Promise<boolean>
  stop(): Promise<void>
  earlier(): Promise<void>
}

// 只查最后两条分隔线之间的输入区。上方的历史消息可能包含提示符和审批文案。
export function claudePrompt(lines: string[] | null): string | null {
  if (!lines) return null
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s*─{8}/u.test(lines[i]!)) continue
    if (bottom < 0) {
      bottom = i
      if (lines.slice(i + 1).some((line) => /enter to (?:select|confirm)|esc to cancel|❯/iu.test(line))) return null
      continue
    }
    const input = lines.slice(i + 1, bottom).join('\n').trim()
    return /^❯(?:\s|$)/u.test(input) ? input.slice(1).trim() : null
  }
  return null
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const compact = (s: string) => s.replace(/\s+/gu, '')
function echoed(before: string, next: string, text: string, image: boolean) {
  const current = compact(next)
  const previous = compact(before)
  if (!current.startsWith(previous) || current.length === previous.length) return false
  const added = current.slice(previous.length)
  if (image) return /^\[Image#\d+\]$/u.test(added)
  return added === compact(text) || /^\[Pastedtext#\d+(?:\+\d+lines?)?\]$/iu.test(added)
}

export function createTerminalChat(
  rpc: TerminalChatRpc, screen: () => string[] | null, onState: (state: TerminalChatState) => void,
  binding: { termId: string; sessionId: string },
): TerminalChatController {
  let disposed = false
  let started = false
  let visible = true
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let before: string | undefined
  let after: string | undefined
  let entries: TerminalTranscriptEntry[] = []
  let latest: TerminalChatReadResult | undefined
  let actionError: string | null = null
  let reading: Promise<void> | undefined
  let state: TerminalChatState = {
    items: [], loading: true, hasEarlier: false, sending: false, working: false,
    blocked: false, writable: false, error: null, notice: null,
  }
  function update(patch: Partial<TerminalChatState>) {
    if (disposed) return
    if ((Object.keys(patch) as (keyof TerminalChatState)[]).every((key) => state[key] === patch[key])) return
    state = { ...state, ...patch }
    onState(state)
  }

  async function read(earlier = false) {
    if (disposed) return
    try {
      const page = await rpc.read({ ...binding, ...(earlier ? { before } : { after }) })
      if (disposed) return
      latest = page
      let items = state.items
      if (!page.unavailable) {
        const replace = page.reset || (!earlier && !after)
        if (replace || page.entries.length) {
          entries = replace ? page.entries : earlier ? [...page.entries, ...entries] : [...entries, ...page.entries]
          items = terminalTranscriptItems(entries)
        }
        if (replace || earlier) before = page.before
        if (replace || !earlier) after = page.after
      }
      const working = page.status?.state === 'working'
      const blocked = page.status?.state === 'blocked'
      const lines = screen()
      const ready = page.writable && !!lines && (working || claudePrompt(lines) === '')
      const notice = !blocked && !state.sending && !ready ? t('请到终端检查提示或未发送的输入。')
        : page.unavailable ? t('尚未读到会话记录，可在终端查看实时输出。') : null
      update({ items, model: page.model, modelIds: page.modelIds, loading: false, hasEarlier: !!before, working, blocked, writable: ready && !blocked, error: actionError, notice })
    } catch {
      latest = undefined
      update({ loading: false, writable: false, error: t('读取终端聊天失败，正在重试。') })
    }
  }

  // 向前翻页与增量读取串行，防止后到的快照覆盖已接收的消息。
  async function refresh(earlier = false) {
    while (reading) await reading
    if (disposed || (earlier && !before)) return
    reading = read(earlier).finally(() => { reading = undefined })
    await reading
  }
  async function poll() {
    const current = generation
    if (!state.sending) await refresh()
    if (!disposed && visible && generation === current) timer = setTimeout(poll, state.working ? 550 : 1200)
  }

  async function submit(text: string, images: string[], stop: boolean) {
    if (disposed || !visible || state.sending || !state.writable || state.working !== stop) return false
    if (!stop && !text.trim() && !images.length) return false
    const command = !stop && !images.length && isTerminalChatCommand(text.trim(), !!state.modelIds)
    if (command) text = text.trim()
    if (!stop && !command && /^[!/]/u.test(text.trimStart())) {
      actionError = t('请在终端中输入命令。')
      update({ error: actionError })
      return false
    }
    const previous = latest
    // 切回终端即放弃未写出的按键，即便在一次 RPC 期间切走又切回也不能继续。
    const current = generation
    const cancelled = () => disposed || !visible || generation !== current
    actionError = null
    update({ sending: true, error: null })
    try {
      await refresh()
      if (cancelled() || !latest || !state.writable || latest.revision !== previous?.revision || state.working !== stop) throw new Error()
      const start = latest
      const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
      let revision = start.revision
      const write = async (action: TerminalChatInputParams['action'], body?: string) => {
        if (cancelled() || !screen()) throw new Error()
        const result = await rpc.input({ ...binding, revision, sendId, action, text: body })
        revision = result.revision
      }
      if (stop) {
        await write('stop')
        return true
      }
      let expected = ''
      const paste = async (body: string, image: boolean) => {
        if (claudePrompt(screen()) !== expected) throw new Error()
        await write(command ? 'command' : image ? 'image' : 'paste', body)
        // PTY 写入成功只代表排队。确认 xterm 已画出本次粘贴，再单独发回车。
        const deadline = Date.now() + 5000 + Math.min(20000, body.length / 32)
        do {
          await delay(80)
          if (cancelled()) throw new Error()
          const next = claudePrompt(screen())
          if (next !== null && (command ? next === body : echoed(expected, next, body, image))) {
            expected = next
            return
          }
        } while (Date.now() < deadline)
        throw new Error()
      }
      for (const image of images) await paste(image, true)
      if (text.trim()) await paste(text, false)
      await delay(100)
      if (cancelled() || claudePrompt(screen()) !== expected) throw new Error()
      await write('submit')
      // CLI 命令结果在原终端展示，写入成功不代表选择或审批已经完成。
      if (command) return true
      // 只接受官方提交事件作为确认。回执丢失时保留草稿，禁止自动重发。
      for (let i = 0; i < 12 && !disposed; i++) {
        await delay(250)
        await refresh()
        if (!latest) break
        if (latest.submitted === sendId) return true
      }
      throw new Error()
    } catch {
      actionError = stop ? t('无法确认停止，请切到终端检查。') : t('未确认发送，草稿已保留。请先检查终端，避免重复发送。')
      return false
    } finally {
      update({ sending: false, error: actionError ?? state.error })
      if (!disposed && visible) void refresh()
    }
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      onState(state)
      if (visible) void poll()
    },
    setVisible(next) {
      if (disposed || visible === next) return
      visible = next
      generation++
      clearTimeout(timer)
      if (visible && started) void poll()
    },
    dispose() { disposed = true; clearTimeout(timer) },
    send: (text, images = []) => submit(text, images, false),
    async stop() { await submit('', [], true) },
    earlier: () => refresh(true),
  }
}
