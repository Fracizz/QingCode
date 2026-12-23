// Claude 终端聊天的侧边对话：与主聊侧聊对齐，从当前终端会话分出一个新的 Claude 终端，在右侧以聊天视图打开。
// 分支由官方 CLI 的 --resume/--fork-session 创建，从较早的内容提问时由目标机先分出到该轮为止的会话；关闭时结束分支终端，分支会话留在会话列表。
import { AGENT_CAPABILITIES, type TermInfo } from '@qn/protocol'
import { basename, mergeDraftInput, t, terminalForkTitle, translateMessage } from '@qn/codex-client'
import { create } from 'zustand'
import { friendlyError } from '../../lib/errors'
import { sideOwnerKey } from '../../store/codexState'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'
import { terminalAgentLaunch } from './agentConversation'
import { agentTerminalEntries, useAgentTerminals } from './agentTerminals'
import { useTerminalDock } from './dockState'

/** send：用户已选择直接发送（排队消息「侧边栏继续」），侧聊就绪后自动发出；否则只预填。files 是已在目标机上的附件，annotations 是划词引用。 */
export type TerminalSideSeed = { id: number; text: string; annotations?: { quote: string; comment: string }[]; files?: { name: string; path: string }[]; send?: true
  /** 自动发送已结束，或内容已交给用户确认。 */
  onSettled?: () => void }

export type TerminalSideChat = {
  targetId: string
  cwd: string
  /** 主终端聊天的会话；分支从这里创建。 */
  parent: string
  /** 只继承到这条消息为止的历史；缺省时继承全部。创建失败后重试沿用。 */
  forkAt?: string
  open: boolean
  opening?: boolean
  error?: string
  info?: TermInfo
  /** 首条内容，用作多个侧聊切换时的标题。 */
  label?: string
  /** 有内容等着自动发送。切到别的侧聊时继续挂载，发出后再卸下。 */
  awaitingSend?: true
  /** 待填入侧聊输入框的内容，由侧聊视图按 id 消费一次。 */
  seed?: TerminalSideSeed
}

export type TerminalSideRequest = { targetId: string; cwd: string; parent: string; forkAt?: string; title?: string; quote?: string; draft?: string; draftFiles?: string[]; send?: true
  /** 另开一个侧聊，不沿用已打开的。 */
  add?: true }

type State = {
  /** 键的规则与主聊侧聊相同：第一个用 owner，其余带序号。 */
  chats: Record<string, TerminalSideChat>
  /** owner → 当前选中的侧聊键。 */
  active: Record<string, string>
  /** 打开或展开 owner（主终端聊天）对应的侧聊；quote、draft 和 draftFiles 预填到侧聊输入框，带 send 时就绪后自动发送。 */
  open: (owner: string, request: TerminalSideRequest) => Promise<void>
  collapse: (owner: string) => void
  select: (key: string) => void
  /** 结束分支终端并移除侧聊。分支会话保留在会话列表中，可从列表继续。 */
  end: (key: string) => Promise<boolean>
}

/** 侧聊终端归属单独的作用域，不出现在项目终端标签里。 */
export const terminalSideScope = (key: string) => 'side:' + key

let seedId = 0
let keySeq = 0

export const terminalSideKeys = (chats: State['chats'], owner: string) => Object.keys(chats).filter((key) => sideOwnerKey(key) === owner)

/** owner 当前选中的侧聊键。还没有侧聊时返回 owner。 */
export function currentTerminalSideKey({ chats, active }: Pick<State, 'chats' | 'active'>, owner: string): string {
  const key = active[owner]
  return key && chats[key] ? key : chats[owner] ? owner : terminalSideKeys(chats, owner)[0] ?? owner
}

/** 选中一个侧聊并展开，同一 owner 只展开一个。 */
function shown({ chats, active }: Pick<State, 'chats' | 'active'>, key: string): Pick<State, 'chats' | 'active'> {
  const owner = sideOwnerKey(key)
  return {
    chats: Object.fromEntries(Object.entries(chats).map(([id, chat]) =>
      [id, sideOwnerKey(id) === owner && chat.open !== (id === key) ? { ...chat, open: id === key } : chat])),
    active: { ...active, [owner]: key },
  }
}

/** 分支还没建好（或创建失败）时，上一条内容尚未填入输入框，与新内容合并，避免已出队的消息丢失。 */
function mergeSeeds(pending: TerminalSideSeed | undefined, next: TerminalSideSeed | undefined): TerminalSideSeed | undefined {
  if (!pending || !next) return next ?? pending
  const { text, attachments } = mergeDraftInput({ text: pending.text.trimEnd(), attachments: pending.files ?? [] },
    { text: next.text, attachments: next.files ?? [] })
  const annotations = [...(pending.annotations ?? []), ...(next.annotations ?? [])]
  return { id: next.id, text, ...(annotations.length ? { annotations } : {}), ...(attachments.length ? { files: attachments } : {}), ...(pending.send && next.send ? { send: true, onSettled: next.onSettled } : {}) }
}

export const useTerminalSideChats = create<State>((set, get) => {
  const patch = (owner: string, change: Partial<TerminalSideChat>) => set((state) => {
    const current = state.chats[owner]
    return current ? { chats: { ...state.chats, [owner]: { ...current, ...change } } } : state
  })
  return {
    chats: {},
    active: {},
    open: async (ownerKey, { targetId, cwd, parent, forkAt: requestedAt, title, quote, draft, draftFiles = [], send, add }) => {
      const selected = currentTerminalSideKey(get(), ownerKey)
      const previous = get().chats[selected]
      // 创建失败的侧聊仍沿用，重试时把内容一并带上。
      const owner = add && previous && (previous.info || previous.opening) ? `${ownerKey}\n${++keySeq}` : selected
      const current = get().chats[owner]
      const files = draftFiles.map((path) => ({ name: basename(path), path }))
      const seed = mergeSeeds(current?.info ? undefined : current?.seed, quote?.trim() || draft || files.length
        ? { id: ++seedId, text: draft ?? '', ...(quote?.trim() ? { annotations: [{ quote, comment: '' }] } : {}), ...(files.length ? { files } : {}), ...(send ? { send, onSettled: () => { if (get().chats[owner]?.awaitingSend) patch(owner, { awaitingSend: undefined }) } } : {}) } : undefined)
      if (current && (current.info || current.opening)) {
        patch(owner, seed ? { seed, ...(seed.send ? { awaitingSend: true } : {}) } : {})
        set((state) => shown(state, owner))
        return
      }
      const forkAt = requestedAt ?? current?.forkAt
      set((state) => ({ chats: { ...state.chats, [owner]: { targetId, cwd, parent, ...(forkAt ? { forkAt } : {}), open: true, opening: true,
        ...(seed ? { seed, label: seed.text.trim() || seed.annotations?.[0]?.quote } : {}), ...(seed?.send ? { awaitingSend: true } : {}) } } }))
      set((state) => shown(state, owner))
      const termId = crypto.randomUUID()
      useTerminalDock.getState().rememberOwner(targetId, termId, terminalSideScope(owner))
      try {
        const forkName = AGENT_CAPABILITIES.claude.terminalForkNameSince ? terminalForkTitle(title) : undefined
        const agent = terminalAgentLaunch(useSettings.getState().settings, targetId,
          { kind: 'claude', from: parent, fork: true, ...(forkName ? { forkName } : {}), ...(forkAt ? { forkAt } : {}) })
        const info = await serverCall(targetId, 'term.open', { cwd, termId, agent })
        // 视图挂载前输出由 daemon 缓冲，与新建终端标签一致。
        void serverCall(targetId, 'term.detach', { termId: info.termId }).catch(() => {})
        const terminals = useAgentTerminals.getState()
        const added = agentTerminalEntries([info])
        if (added.length) terminals.setEntries(targetId, [...(terminals.entries[targetId] ?? []).filter((entry) => entry.termId !== info.termId), ...added])
        terminals.bump()
        if (get().chats[owner]) patch(owner, { opening: false, info })
        else void serverCall(targetId, 'term.close', { termId: info.termId }).catch(() => {})
      } catch (error) {
        patch(owner, { opening: false, error: translateMessage(friendlyError(error, t('创建分支对话失败'))) })
      }
    },
    collapse: (owner) => patch(currentTerminalSideKey(get(), owner), { open: false }),
    select: (key) => { if (get().chats[key]) set((state) => shown(state, key)) },
    end: async (key) => {
      const chat = get().chats[key]
      if (!chat) return true
      let closed = true
      if (chat.info) {
        // 终端可能已自行退出；关闭失败时仍卸下侧聊，分支终端留在侧栏对话列表中可另行结束。
        closed = await serverCall(chat.targetId, 'term.close', { termId: chat.info.termId }).then(() => true, (error: unknown) => {
          useTargets.setState({ notice: translateMessage(friendlyError(error, t('关闭终端失败'))) })
          return false
        })
        useAgentTerminals.getState().bump()
      }
      set((state) => {
        const ownerKey = sideOwnerKey(key)
        const keys = terminalSideKeys(state.chats, ownerKey)
        const wasCurrent = currentTerminalSideKey(state, ownerKey) === key
        const index = keys.indexOf(key)
        const { [key]: removed, ...chats } = state.chats
        if (!wasCurrent) return { chats }
        const { [ownerKey]: _key, ...active } = state.active
        const next = keys[index + 1] ?? keys[index - 1]
        if (!next) return { chats, active }
        // 面板保持展开，由相邻的侧聊接着显示。
        return removed?.open ? shown({ chats, active }, next) : { chats, active: { ...active, [ownerKey]: next } }
      })
      return closed
    },
  }
})
