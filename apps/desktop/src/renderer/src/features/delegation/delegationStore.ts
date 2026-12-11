// 跨目标派发（T55）的界面状态：设置、任务列表，以及任务结束后把结果投递回主控会话。
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'
import type { DelegatedTask, DelegationApplyMode, DelegationApplyResult, DelegationSettings, DelegationStartParams } from '../../../../shared/backendApi'
import { delegationAttentionKey } from '../../../../shared/delegationAttention'
import { targetDisplayName } from '../../components/targetName'
import { sessionKey } from '../../lib/agents'
import { call, on, onBackendRestart } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { AGENT_CAPABILITIES, isTerminalDelegationStatus } from '@qn/protocol'
import { openAgentTerminal, prefersTerminal } from '../terminal/agentConversation'
import { agentThreadKey, useAgentTerminals } from '../terminal/agentTerminals'
import { useTerminalDock } from '../terminal/dockState'
import { useSettings } from '../settings/settingsStore'
import {
  approvalWakeKey, approvalWakeText, DEFAULT_DELEGATION_SETTINGS, MAX_REVIEW_NOTES, shouldWake, shouldWakeForApproval, statusLabel,
  taskTitle, wakeKey, wakeText, type ReviewNote,
} from './delegationModel'

/** 已唤醒过的任务轮次，存本机：界面重载后不重复投递。 */
const WOKEN_STORAGE_KEY = 'qn.delegation.woken'
const WOKEN_LIMIT = 200
/** 全局发送锁被占用时的重试：发送一般在数秒内结束。 */
const WAKE_RETRY_MS = 2000
const WAKE_RETRIES = 15

function coordinatorTargets(settings: DelegationSettings): readonly string[] | 'all' {
  if (!settings.enabled) return []
  return settings.useConnectedTargets && settings.coordinators.length === 0 ? 'all' : settings.coordinators
}

/** 派发对话框的打开参数：发起项目、可选的发起对话和预填任务。 */
/** agent 为发起对话的 Agent，「交给当前对话安排」要按它把消息发回该对话。 */
export type DispatchRequest = { targetId: string; cwd: string; threadId?: string; agent?: AgentKind; terminalId?: string; prompt?: string }

type DelegationState = {
  settings: DelegationSettings
  /** 持久化后才更新，终端预热读取的是 backend 已生效的主控授权。 */
  savedCoordinatorTargets: readonly string[] | 'all'
  tasks: Record<string, DelegatedTask>
  loaded: boolean
  error: string | null
  /** 主控会话尚未加载、无法自动投递的任务，界面提供「通知主控」。 */
  pendingWakes: Record<string, true>
  load: () => Promise<void>
  save: (next: DelegationSettings) => Promise<boolean>
  stop: (id: string) => Promise<void>
  /** 在卡片上答复终端执行方的待审批项；失败时抛出，由卡片显示原因。 */
  decide: (task: DelegatedTask, decision: 'accept' | 'decline') => Promise<void>
  /** 清理 worktree 任务的独立工作区（保留分支）；执行方发现未提交或被忽略的文件时拒绝。 */
  cleanup: (id: string) => Promise<boolean>
  receive: (task: DelegatedTask) => void
  /** 打开主控会话并投递结果，供未能自动投递时由用户触发。 */
  wakeNow: (id: string) => Promise<void>
  /** 当前打开的派发、任务详情和审阅对话框。 */
  dispatch: DispatchRequest | null
  detailId: string | null
  reviewId: string | null
  openDispatch: (request: DispatchRequest) => void
  closeDispatch: () => void
  openTaskDetail: (id: string) => void
  closeTaskDetail: () => void
  openReview: (id: string) => void
  closeReview: () => void
  /** 界面派发：失败时抛出，由对话框显示原因。 */
  start: (params: DelegationStartParams) => Promise<DelegatedTask[]>
  /** 给已结束的执行方会话追加一句要求。 */
  send: (id: string, prompt: string) => Promise<void>
  apply: (id: string, mode: DelegationApplyMode, revision?: string) => Promise<DelegationApplyResult>
  /** 看板「关闭」或「恢复」：失败时抛出。 */
  dismiss: (id: string, dismissed: boolean) => Promise<void>
  ignoreAttention: (task: DelegatedTask, ignored: boolean) => Promise<void>
  /** 审阅页的行内批注，按任务暂存在本窗口，发回执行方后清空。 */
  notes: Record<string, ReviewNote[]>
  addNote: (taskId: string, note: Omit<ReviewNote, 'id'>) => boolean
  removeNote: (taskId: string, noteId: string) => void
  clearNotes: (taskId: string) => void
  /** 已查看过结果的任务轮次，键为 wakeKey。 */
  seen: Record<string, true>
  /** 任务已结束时记为已查看；进行中的任务不记，结束后仍提示有新结果。 */
  markSeen: (task: DelegatedTask) => void
}

/** 切到派发看板，终端布局随当前主区页面暂时隐藏。 */
export function openDelegationBoard(): void {
  if (useDock.getState().view === 'delegations') return
  transitionLayout('view', () => useDock.getState().setView('delegations'))
}

function readWoken(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(WOKEN_STORAGE_KEY) ?? '[]')
    return new Set(Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : [])
  } catch {
    return new Set()
  }
}

const woken = readWoken()

function markWoken(key: string): void {
  woken.add(key)
  const list = [...woken].slice(-WOKEN_LIMIT)
  try {
    localStorage.setItem(WOKEN_STORAGE_KEY, JSON.stringify(list))
  } catch {
    // 存储不可用时只在本次运行内去重。
  }
}

/** 用户看过结果的任务轮次（id:turns），存本机：侧栏子行和普通会话一样，看过的完成状态不再显示绿勾。 */
const SEEN_STORAGE_KEY = 'qn.delegation.seen'
const SEEN_LIMIT = 300

function readSeen(): Record<string, true> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) ?? '[]')
    return Object.fromEntries((Array.isArray(raw) ? raw : []).filter((value): value is string => typeof value === 'string').map((key) => [key, true]))
  } catch {
    return {}
  }
}

function saveSeen(seen: Record<string, true>): void {
  try {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(Object.keys(seen).slice(-SEEN_LIMIT)))
  } catch {
    // 存储不可用时只在本次运行内记住。
  }
}

function workerName(task: DelegatedTask): string {
  const target = useTargets.getState().targets.find((item) => item.id === task.workerTargetId)
  return target ? targetDisplayName(target) : task.workerTargetId
}

/** 主控会话已在本次运行中加载时才能安全地排队投递；未加载的会话直接 send 会跳过恢复步骤。 */
function coordinatorLoaded(task: DelegatedTask): boolean {
  if (!task.originThreadId || !task.originAgent) return false
  const session = useCodex.getState().sessions[sessionKey(task.originTargetId, task.originAgent)]
  return !!session?.state.threads[task.originThreadId]
}

async function deliver(task: DelegatedTask, text = wakeText(task, workerName(task))): Promise<boolean> {
  if (task.originTerminalId || !task.originThreadId || !task.originAgent) return false
  for (let attempt = 0; attempt < WAKE_RETRIES; attempt++) {
    const sent = await useCodex.getState().send(text, {
      targetId: task.originTargetId, agent: task.originAgent, threadId: task.originThreadId, mode: 'queue',
    })
    if (sent) return true
    await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_MS))
  }
  return false
}

function notify(task: DelegatedTask): void {
  try {
    const notification = new Notification(t('派发任务已结束'), {
      body: t('{target} 上的任务：{status}。打开主控会话后可把结果发给它。', { target: workerName(task), status: statusLabel(task.status) }),
    })
    notification.onclick = () => window.focus()
  } catch {
    // 系统禁用通知时静默，任务列表仍会提示。
  }
}

export const useDelegation = create<DelegationState>((set, get) => ({
  settings: DEFAULT_DELEGATION_SETTINGS,
  savedCoordinatorTargets: [],
  tasks: {},
  loaded: false,
  error: null,
  pendingWakes: {},
  dispatch: null,
  detailId: null,
  reviewId: null,
  openDispatch(request) {
    set({ dispatch: request })
  },
  closeDispatch() {
    set({ dispatch: null })
  },
  openTaskDetail(id) {
    set({ detailId: id })
  },
  closeTaskDetail() {
    set({ detailId: null })
  },
  openReview(id) {
    set({ detailId: null, reviewId: id })
  },
  closeReview() {
    set({ reviewId: null })
  },
  async start(params) {
    const tasks = await call('delegation.start', params)
    // 推送可能先于返回值到达，按更新时间合并，避免旧记录覆盖新状态。
    set((state) => {
      const next = { ...state.tasks }
      for (const task of tasks) {
        const known = next[task.id]
        if (!known || known.updatedAt <= task.updatedAt) {
          next[task.id] = known?.dispatchRoute && !task.dispatchRoute ? { ...task, dispatchRoute: known.dispatchRoute } : task
        }
      }
      return { tasks: next }
    })
    return tasks
  },
  async send(id, prompt) {
    const task = await call('delegation.send', { id, prompt })
    get().receive(task)
  },
  async apply(id, mode, revision) {
    return call('delegation.apply', { id, mode, ...(revision ? { revision } : {}) })
  },
  async dismiss(id, dismissed) {
    get().receive(await call('delegation.dismiss', { id, dismissed }))
  },
  async ignoreAttention(task, ignored) {
    const attention = delegationAttentionKey(task)
    if (attention) get().receive(await call('delegation.ignoreAttention', { id: task.id, attention, ignored }))
  },
  seen: readSeen(),
  markSeen(task) {
    const key = wakeKey(task)
    if (!isTerminalDelegationStatus(task.status) || get().seen[key]) return
    const seen = { ...get().seen, [key]: true as const }
    set({ seen })
    saveSeen(seen)
  },
  notes: {},
  addNote(taskId, note) {
    const list = get().notes[taskId] ?? []
    if (list.length >= MAX_REVIEW_NOTES) return false
    set((state) => ({ notes: { ...state.notes, [taskId]: [...list, { ...note, id: crypto.randomUUID() }] } }))
    return true
  },
  removeNote(taskId, noteId) {
    set((state) => ({ notes: { ...state.notes, [taskId]: (state.notes[taskId] ?? []).filter((note) => note.id !== noteId) } }))
  },
  clearNotes(taskId) {
    set((state) => {
      const { [taskId]: _removed, ...rest } = state.notes
      return { notes: rest }
    })
  },
  async load() {
    try {
      const [settings, tasks] = await Promise.all([call('delegation.getSettings'), call('delegation.list')])
      // 首次加载的历史任务只记为已见，不补发唤醒：结束时界面可能没开，主控会话也早已继续。
      for (const task of tasks) if (task.originThreadId && !task.originTerminalId) markWoken(wakeKey(task))
      set({ settings, savedCoordinatorTargets: coordinatorTargets(settings),
        tasks: Object.fromEntries(tasks.map((task) => [task.id, task])), loaded: true, error: null })
    } catch (error) {
      set({ error: friendlyError(error), loaded: true })
    }
  },
  async save(next) {
    const previous = get().settings
    set({ settings: next, error: null })
    try {
      const settings = await call('delegation.saveSettings', next)
      set({ settings, savedCoordinatorTargets: coordinatorTargets(settings) })
      return true
    } catch (error) {
      set({ settings: previous, error: friendlyError(error) })
      return false
    }
  },
  async stop(id) {
    try {
      await call('delegation.stop', { id })
    } catch (error) {
      set({ error: friendlyError(error) })
    }
  },
  async decide(task, decision) {
    const pending = task.pendingApproval
    if (!pending) return
    await call('delegation.decide', { targetId: task.workerTargetId, id: task.id, requestId: String(pending.requestId), decision })
  },
  async cleanup(id) {
    try {
      await call('delegation.cleanup', { id })
      return true
    } catch (error) {
      set({ error: friendlyError(error) })
      return false
    }
  },
  receive(task) {
    const previous = get().tasks[task.id]
    // 界面派发的返回值和推送会交错到达，旧记录不覆盖新状态。
    if (previous && previous.updatedAt > task.updatedAt) return
    set((state) => ({ tasks: { ...state.tasks, [task.id]: task } }))
    if (shouldWakeForApproval(task, get().settings, woken)) {
      // 主控代批：主控会话在本次运行里加载过才投递，否则仍由用户在执行方对话里处理。
      markWoken(approvalWakeKey(task)!)
      if (coordinatorLoaded(task)) void deliver(task, approvalWakeText(task, workerName(task)))
      return
    }
    if (!shouldWake(previous, task, woken)) return
    markWoken(wakeKey(task))
    if (!coordinatorLoaded(task)) {
      set((state) => ({ pendingWakes: { ...state.pendingWakes, [task.id]: true } }))
      notify(task)
      return
    }
    void deliver(task).then((sent) => {
      if (!sent) set((state) => ({ pendingWakes: { ...state.pendingWakes, [task.id]: true } }))
    })
  },
  async wakeNow(id) {
    const task = get().tasks[id]
    if (!task?.originThreadId || !task.originAgent || task.originTerminalId) return
    openCoordinator(task)
    await useCodex.getState().openThread(task.originThreadId, task.originAgent)
    if (await deliver(task)) {
      set((state) => {
        const { [id]: _done, ...rest } = state.pendingWakes
        return { pendingWakes: rest }
      })
    }
  },
}))

/** 切到主控所在目标；cwd 未知时保持当前上下文，openThread 会按会话自身的目录显示。 */
function openCoordinator(task: DelegatedTask): void {
  const targets = useTargets.getState()
  if (targets.selectedId !== task.originTargetId) targets.select(task.originTargetId)
}

/** 打开发起任务的对话（看板用）：终端主控始终按终端定位。 */
export function openOriginConversation(task: DelegatedTask): void {
  if (!(task.originTerminalId ? task.originCwd : task.originThreadId)) return
  const targets = useTargets.getState()
  if (targets.selectedId !== task.originTargetId) targets.select(task.originTargetId)
  const codex = useCodex.getState()
  if (task.originCwd && (codex.currentTargetId !== task.originTargetId || codex.currentCwd !== task.originCwd)) {
    codex.setContext(task.originTargetId, task.originCwd)
  }
  if (task.originTerminalId && task.originCwd) {
    const { originTargetId: targetId, originTerminalId: termId, originCwd: cwd } = task
    useDock.getState().setView('chat')
    useTerminalDock.getState().focus({ targetId, cwd, termId, onMissing: () => {
      openDelegationBoard()
      const connected = useTargets.getState().states[targetId]?.state === 'ready'
      useTargets.setState({ notice: connected ? t('发起派发的终端已关闭。') : t('请先连接目标') })
    } })
    return
  }
  if (task.originThreadId) void codex.openThread(task.originThreadId, task.originAgent)
}

/**
 * 打开执行方会话，和定时任务的运行记录一致：先切目标，再按会话目录切上下文（切目标后项目列表不再恢复上次项目覆盖它）。
 * 终端执行方按原会话查找终端。对话执行方默认用终端查看时，任务结束后续接原会话，
 * 运行中分出新会话以避免同时写入原会话，等你处理时打开对话页。
 */
export function openWorkerThread(task: DelegatedTask): void {
  const { threadId, workerTargetId: targetId, agent, cwd } = task
  if (!threadId && !task.termId) return
  useDelegation.getState().markSeen(task)
  const targets = useTargets.getState()
  if (targets.selectedId !== targetId) targets.select(targetId)
  const codex = useCodex.getState()
  if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) codex.setContext(targetId, cwd)
  // 派发记录的 termId 只跟踪执行进程。会话续接到新标签后仍可按原会话 id 打开。
  if (threadId && !AGENT_CAPABILITIES[agent].chat) {
    const link = useAgentTerminals.getState().links[targetId]?.[agentThreadKey(agent, threadId)]
    useTerminalDock.getState().focus({
      targetId, cwd, termId: link?.termId ?? task.termId, session: { agent, id: threadId },
      onMissing: () => resumeWorkerTerminal(task),
    })
    return
  }
  if (task.termId) {
    useDock.getState().setView('chat')
    useTerminalDock.getState().focus({ targetId, cwd, termId: task.termId, onMissing: () => resumeWorkerTerminal(task) })
    return
  }
  if (!threadId) return
  const link = useAgentTerminals.getState().links[targetId]?.[agentThreadKey(agent, threadId)]
  if (link) {
    useDock.getState().setView('chat')
    useTerminalDock.getState().focus({ targetId, cwd, termId: link.termId })
    return
  }
  // 等审批或回答的任务要在对话页处理，终端分支里的 CLI 代替不了原会话的审批。
  if (task.status !== 'waiting' && prefersTerminal(useSettings.getState().settings, targetId, agent)) {
    if (isTerminalDelegationStatus(task.status)) {
      openAgentTerminal(targetId, cwd, { kind: agent, from: threadId })
      return
    }
    // 运行中：派发进程仍在写原会话，终端里分出新会话，不与它同写；已为这个会话分出的终端还在时直接切过去。
    // 启动中的会话可能还没落盘（Codex 首轮开始前），无法分支，先在对话页看进度。
    if (task.status !== 'running') return void codex.openThread(threadId, agent)
    const fork = useAgentTerminals.getState().entries[targetId]
      ?.find((entry) => entry.kind === agent && entry.from === threadId && entry.fork)
    if (fork) {
      useDock.getState().setView('chat')
      useTerminalDock.getState().focus({ targetId, cwd: fork.cwd, termId: fork.termId })
      return
    }
    openAgentTerminal(targetId, cwd, { kind: agent, from: threadId, fork: true }, taskTitle(task.prompt, task.title))
    return
  }
  void codex.openThread(threadId, agent)
}

/** 终端执行方的终端已不在：任务结束后按原会话在终端续接；仍在进行时不另起进程，提示稍后再看。 */
function resumeWorkerTerminal(task: DelegatedTask): void {
  const { threadId, workerTargetId: targetId, agent, cwd } = task
  if (threadId && isTerminalDelegationStatus(task.status)) return openAgentTerminal(targetId, cwd, { kind: agent, from: threadId })
  const connected = useTargets.getState().states[targetId]?.state === 'ready'
  useTargets.setState({ notice: connected ? t('执行方终端已关闭。') : t('请先连接目标') })
}

let started = false

/** 在应用启动时调用一次：加载设置与任务，订阅 backend 推送。 */
export function startDelegationSync(): void {
  if (started) return
  started = true
  void useDelegation.getState().load()
  on('delegation.changed', ({ task }) => useDelegation.getState().receive(task))
  onBackendRestart(() => { void useDelegation.getState().load() })
}
