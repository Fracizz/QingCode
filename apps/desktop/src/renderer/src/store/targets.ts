import { isTargetDisabled, mergeTargetListStates, t, translateMessage } from '@qn/codex-client'
import { createProgressTimeout } from '@qn/protocol'
import { create } from 'zustand'
import { LOCAL_TARGET } from '../../../shared/backendApi'
import type {
  DirectTarget,
  DirectTargetInput,
  EnableDirectParams,
  HostKeyPrompt,
  SshTarget,
  SshTargetInput,
  Target,
  TargetProbe,
  TargetStateEvent,
} from '../../../shared/backendApi'
import { call, on, onBackendRestart } from '../lib/backend'
import { friendlyError } from '../lib/errors'
import { moveId, orderByIds, type ListPlacement } from '../lib/listOrder'
import { isTargetActive, isTargetBusy } from '../lib/targetStatus'

export type ConnectCredentials = {
  password?: string
  passphrase?: string
  remember?: boolean
}

type TargetsState = {
  targets: Target[]
  selectedId: string
  /** 侧栏里铺开的目标（本机启用时自动显示，不在列表里），用户可同时操作多个远程连接。 */
  sidebarIds: string[]
  sidebarOrder: string[]
  states: Record<string, TargetStateEvent>
  connectErrors: Record<string, string>
  /** 按目标记录本次失败的侧栏提示是否已关闭。 */
  dismissedSidebarErrors: Record<string, true>
  /** 用户在“连接”页看过的失败（目标 id → 失败详情），用于熄灭侧栏红点。 */
  seenErrors: Record<string, string>
  prompts: HostKeyPrompt[]
  loaded: boolean
  error: string | null
  notice: string | null
  load: () => Promise<void>
  /** 返回能否恢复上次对话。启动时本就会自动连接的 SSH 主机直接切过去，不受 restoreLast 限制。 */
  connectOnStartup: (restoreLast: boolean, conversationTargetId?: string) => boolean
  select: (id: string) => void
  showInSidebar: (id: string) => void
  hideFromSidebar: (id: string) => void
  moveSidebarTarget: (id: string, anchorId: string, placement: ListPlacement) => void
  save: (input: SshTargetInput | DirectTargetInput) => Promise<SshTarget | DirectTarget>
  setEnabled: (id: string, enabled: boolean) => Promise<void>
  setAutoConnectOnStartup: (id: string, enabled: boolean) => Promise<void>
  test: (input: SshTargetInput, credentials: ConnectCredentials) => Promise<TargetProbe>
  enableDirect: (params: EnableDirectParams) => Promise<SshTarget>
  disableDirect: (id: string, credentials?: { password?: string; passphrase?: string }) => Promise<SshTarget>
  remove: (id: string) => Promise<void>
  connect: (id: string, credentials?: ConnectCredentials, startup?: boolean) => Promise<void>
  forceUpdate: (id: string) => Promise<void>
  disconnect: (id: string) => Promise<void>
  forgetSecret: (id: string) => Promise<void>
  respondHostKey: (promptId: string, accept: boolean) => Promise<void>
  markErrorsSeen: () => void
  dismissSidebarError: (id: string) => void
  dismissNotice: () => void
}

let subscribed = false
const connecting = new Map<string, { startup: boolean }>()
const startupQueue = new Set<string>()
let targetRevision = 0
const STARTUP_BACKGROUND_CONNECTIONS = 3
const LAST_TARGET_KEY = 'qn-last-target'
const SIDEBAR_KEY = 'qn-sidebar-targets'
const SIDEBAR_ORDER_KEY = 'qn-sidebar-target-order'
export const TARGET_CONNECTION_TIMEOUT_MS = 120_000

function readLastTargetId(): string | null {
  try {
    return localStorage.getItem(LAST_TARGET_KEY)
  } catch {
    return null
  }
}

function readSidebarIds(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function saveSidebarIds(key: string, ids: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids))
  } catch {
    // 存储不可用时只在本次运行内生效。
  }
}

/** 侧栏要铺开的目标：本机 + 用户加入的 + 当前活动目标，按目标列表顺序。已禁用的目标不显示，重新启用后恢复原位。 */
export function sidebarTargets(targets: Target[], sidebarIds: string[], selectedId: string): Target[] {
  return targets.filter((target) => !isTargetDisabled(target)
    && (target.id === 'local' || target.id === selectedId || sidebarIds.includes(target.id)))
}

// 本机停用时优先沿用已就绪的连接。选中待连接主机不代表同意自动拨号。
function fallbackTarget(targets: Target[], states: TargetsState['states'], exclude?: string): string {
  const available = targets.filter((target) => target.id !== exclude && !isTargetDisabled(target))
  return (available.find((target) => states[target.id]?.state === 'ready')
    ?? available.find((target) => isTargetBusy(states[target.id]?.state ?? 'idle'))
    ?? available.find((target) => target.kind === 'ssh' && allowsStartup(target) && !needsSshPassword(target))
    ?? available[0])?.id ?? LOCAL_TARGET.id
}

export function needsSshPassword(target: Target | undefined): boolean {
  return target?.kind === 'ssh' && target.enabled !== false && target.auth.kind === 'password' && !target.hasSavedSecret && !target.direct
}

/** 收到未连接的 RPC 后，等已有连接或用已配置的方式补连一次。 */
export function restoreTargetConnection(id: string, autoConnect: boolean): Promise<boolean> {
  const { targets, states, connect } = useTargets.getState()
  const busy = isTargetBusy(states[id]?.state ?? 'idle')
  const target = targets.find((item) => item.id === id)
  if (isTargetDisabled(target)) return Promise.resolve(false)
  if (!busy && (!autoConnect || (id !== 'local' && (!target || needsSshPassword(target))))) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      timer.clear()
      unsubscribe()
      resolve(ready)
    }
    // 连接进入新阶段或上传有进度时重新计时，慢网部署不会中途放弃等待。
    const timer = createProgressTimeout(TARGET_CONNECTION_TIMEOUT_MS, () => finish(false), Infinity)
    const unsubscribe = useTargets.subscribe((next, previous) => {
      const status = next.states[id]
      if (status === previous.states[id] || !status) return
      if (isTargetBusy(status.state)) return timer.extend()
      finish(status.state === 'ready')
    })
    if (!busy) void connect(id)
  })
}

/** 侧栏红点：有未查看且仍会自动重连的 SSH 连接失败。关闭自动连接的目标不再主动提醒。 */
export function hasUnseenSshFailure(s: Pick<TargetsState, 'targets' | 'states' | 'seenErrors'>): boolean {
  return s.targets.some((target) => {
    if (target.kind !== 'ssh' || !allowsStartup(target)) return false
    const status = s.states[target.id]
    return status?.state === 'error' && s.seenErrors[target.id] !== (status.detail ?? '')
  })
}

export const useTargets = create<TargetsState>((set, get) => ({
  targets: [],
  selectedId: 'local',
  sidebarIds: readSidebarIds(SIDEBAR_KEY).filter((id) => id !== LOCAL_TARGET.id),
  sidebarOrder: readSidebarIds(SIDEBAR_ORDER_KEY),
  states: {},
  connectErrors: {},
  dismissedSidebarErrors: {},
  seenErrors: {},
  prompts: [],
  loaded: false,
  error: null,
  notice: null,

  load: async () => {
    if (!subscribed) {
      subscribed = true
      onBackendRestart(() => {
        // 新的 backend 进程里没有任何连接，界面上残留的"已连接"是假的：清掉后按原样补连。
        const { states, connect } = get()
        const active = Object.values(states)
          .filter((item) => isTargetActive(item.state))
          .map(({ id }) => ({ id, startup: connecting.get(id)?.startup }))
        connecting.clear()
        set({ states: {}, connectErrors: {}, dismissedSidebarErrors: {}, seenErrors: {}, prompts: [] })
        for (const item of active) void connect(item.id, undefined, item.startup)
      })
      on('target.state', (payload) => {
        useTargets.setState((s) => payload.state !== 'idle' && isTargetDisabled(s.targets.find((target) => target.id === payload.id)) ? s : ({
          states: { ...s.states, [payload.id]: payload },
          connectErrors: payload.state === 'error'
            ? { ...s.connectErrors, [payload.id]: payload.detail || t('连接失败') }
            : omitKey(s.connectErrors, payload.id),
          dismissedSidebarErrors: payload.state === 'error' ? s.dismissedSidebarErrors : omitKey(s.dismissedSidebarErrors, payload.id),
          // 离开失败态后清掉已读记录，下次再失败会重新提醒。
          seenErrors: payload.state === 'error' ? s.seenErrors : omitKey(s.seenErrors, payload.id),
        }))
      })
      on('target.enabled', ({ id, enabled }) => {
        targetRevision++
        applyEnabled(id, enabled)
      })
      // 账户里的机器由 backend 增减，没有单独的目标事件。
      on('account.changed', () => { void get().load() })
      on('hostKey.prompt', (prompt) => {
        useTargets.setState((s) => ({
          prompts: s.prompts.some((item) => item.promptId === prompt.promptId)
            ? s.prompts
            : [...s.prompts, prompt],
        }))
      })
    }
    try {
      const beforeRequest = get().states
      let revision = targetRevision
      let targets = await call('targets.list')
      while (revision !== targetRevision) {
        revision = targetRevision
        targets = await call('targets.list')
      }
      set((state) => {
        const states = mergeTargetListStates(state.states, beforeRequest, targets)
        const selected = targets.find((target) => target.id === state.selectedId)
        const selectedId = isTargetDisabled(selected) ? fallbackTarget(targets, states) : state.selectedId
        return { targets, loaded: true, error: null, states, selectedId }
      })
    } catch (err) {
      set({ error: friendlyError(err, t('加载目标列表失败')) })
    }
  },

  connectOnStartup: (restoreLast, conversationTargetId) => {
    const { states, targets, sidebarIds, connect } = get()
    // 从定时任务等入口打开的对话可能和上次点选的主机不同，优先按实际对话恢复。
    const lastId = restoreLast && conversationTargetId !== LOCAL_TARGET.id ? readLastTargetId() : null
    const last = targets.find((target) => target.id === conversationTargetId &&
      (target.kind === 'ssh' || (target.kind === 'direct' && restoreLast)) && allowsStartup(target) && !needsSshPassword(target))
      ?? targets.find((target) => target.id === lastId && target.kind !== 'local' && allowsStartup(target))
    if (last) {
      get().showInSidebar(last.id)
      set({ selectedId: last.id })
      if ((states[last.id]?.state ?? 'idle') === 'idle' && !needsSshPassword(last)) void connect(last.id, undefined, true)
    }
    const local = targets.find((target) => target.id === LOCAL_TARGET.id)
    if (!isTargetDisabled(local) && (states[LOCAL_TARGET.id]?.state ?? 'idle') === 'idle') void connect(LOCAL_TARGET.id)

    // 当前目标独立启动，已展开到侧栏的 SSH 目标优先占用后台名额。
    const byId = new Map(targets.map((target) => [target.id, target]))
    for (const id of new Set([...sidebarIds, ...byId.keys()])) {
      const target = byId.get(id)
      if (target?.kind === 'ssh' && id !== last?.id && allowsStartup(target) && !needsSshPassword(target) &&
          (states[id]?.state ?? 'idle') === 'idle') startupQueue.add(id)
    }
    const next = async () => {
      for (const id of startupQueue) {
        startupQueue.delete(id)
        const state = get()
        const target = state.targets.find((item) => item.id === id)
        if (target?.kind === 'ssh' && allowsStartup(target) && !needsSshPassword(target) &&
            (state.states[id]?.state ?? 'idle') === 'idle') await state.connect(id, undefined, true)
      }
    }
    for (let slot = 0; slot < STARTUP_BACKGROUND_CONNECTIONS && startupQueue.size; slot++) void next()
    // 仅因本机停用而选中的主机不能绕过手动连接偏好。
    return conversationTargetId === get().selectedId && (conversationTargetId === LOCAL_TARGET.id
      ? !isTargetDisabled(local) : last?.id === conversationTargetId && !needsSshPassword(last))
  },

  select: (id) => {
    get().showInSidebar(id)
    set({ selectedId: id })
    try {
      localStorage.setItem(LAST_TARGET_KEY, id)
    } catch {
      // 存储不可用时，当前窗口仍可切换目标。
    }
  },

  showInSidebar: (id) => {
    if (id === 'local' || get().sidebarIds.includes(id)) return
    const sidebarIds = [...get().sidebarIds, id]
    set({ sidebarIds })
    saveSidebarIds(SIDEBAR_KEY, sidebarIds)
  },

  hideFromSidebar: (id) => {
    const sidebarIds = get().sidebarIds.filter((item) => item !== id)
    set({ sidebarIds })
    saveSidebarIds(SIDEBAR_KEY, sidebarIds)
    const { selectedId, targets, states, select } = get()
    if (selectedId === id) {
      const local = targets.find((target) => target.id === LOCAL_TARGET.id)
      select(isTargetDisabled(local) ? fallbackTarget(targets, states, id) : LOCAL_TARGET.id)
    }
  },

  moveSidebarTarget: (id, anchorId, placement) => {
    const { targets, sidebarOrder } = get()
    // 保留暂时从侧栏隐藏的主机在手动顺序中的位置。
    const order = orderByIds(targets, sidebarOrder).map((target) => target.id)
    const next = moveId(order, id, anchorId, placement)
    if (next === order) return
    saveSidebarIds(SIDEBAR_ORDER_KEY, next)
    set({ sidebarOrder: next })
  },

  save: async (input) => {
    // 后端返回的就是已落库的目标，就地按 id 合并，省一次全量拉取。
    const target = await call('targets.save', input)
    set((s) => ({ targets: upsertTarget(s.targets, target) }))
    return target
  },

  setEnabled: async (id, enabled) => {
    try {
      await call('target.setEnabled', { id, enabled })
      applyEnabled(id, enabled)
    } catch (err) {
      set({ notice: friendlyError(err, t('保存连接失败')) })
    }
  },

  setAutoConnectOnStartup: async (id, enabled) => {
    try {
      await call('target.setAutoConnectOnStartup', { id, enabled })
      set(({ targets }) => ({
        targets: targets.map((target) => target.kind === 'ssh' && target.id === id
          ? { ...target, autoConnectOnStartup: enabled }
          : target),
      }))
    } catch (err) {
      set({ notice: friendlyError(err, t('保存连接失败')) })
    }
  },

  enableDirect: async (params) => {
    const target = await call('target.enableDirect', params)
    set((s) => ({ targets: upsertTarget(s.targets, target) }))
    return target
  },

  disableDirect: async (id, credentials) => {
    const target = await call('target.disableDirect', {
      id,
      ...(credentials?.password ? { password: credentials.password } : {}),
      ...(credentials?.passphrase ? { passphrase: credentials.passphrase } : {}),
    })
    set((s) => ({ targets: upsertTarget(s.targets, target) }))
    return target
  },

  test: (input, { password, passphrase }) =>
    call('target.test', {
      ...input,
      ...(password ? { password } : {}),
      ...(passphrase ? { passphrase } : {}),
    }),

  remove: async (id) => {
    await call('targets.remove', { id })
    startupQueue.delete(id)
    connecting.delete(id)
    targetRevision++
    set((state) => ({ targets: state.targets.filter((target) => target.id !== id) }))
    get().hideFromSidebar(id)
    await get().load()
  },

  connect: async (id, credentials, startup = false) => {
    startupQueue.delete(id)
    if (isTargetDisabled(get().targets.find((target) => target.id === id))) return
    const attempt = { startup }
    connecting.set(id, attempt)
    set((s) => ({
      states: { ...s.states, [id]: { id, state: 'connecting', detail: t('正在连接…') } },
      connectErrors: omitKey(s.connectErrors, id),
      dismissedSidebarErrors: omitKey(s.dismissedSidebarErrors, id),
      seenErrors: omitKey(s.seenErrors, id),
    }))
    try {
      await call('target.connect', { id, ...(credentials ?? {}), ...(startup ? { startup } : {}) })
    } catch (err) {
      if (connecting.get(id) !== attempt) return
      const message = friendlyError(err, t('连接失败'))
      // detail 与后端事件一样保留原文，认证失败等判断依赖它；展示端再翻译。
      const raw = err instanceof Error ? err.message : ''
      const detail = raw && message === translateMessage(raw) ? raw : message
      set((s) => ({
        states: { ...s.states, [id]: { id, state: 'error', detail } },
        connectErrors: { ...s.connectErrors, [id]: message },
      }))
    } finally {
      if (connecting.get(id) === attempt) connecting.delete(id)
    }
  },

  forceUpdate: async (id) => {
    try {
      const { version, updated } = await call('target.forceUpdate', { id })
      // 构建哈希用于后台确认替换；桌面提示采用与安装包一致的发行版本格式。
      const releaseVersion = `v${version.split('+', 1)[0]}`
      const notice = updated
        ? t('Server 已更新至 {version}', { version: releaseVersion })
        : t('Server 已是当前版本 {version}', { version: releaseVersion })
      set({ notice })
    } catch (err) {
      set({ notice: friendlyError(err, t('强制更新 Server 失败')) })
    }
  },

  disconnect: async (id) => {
    startupQueue.delete(id)
    connecting.delete(id)
    try {
      await call('target.disconnect', { id })
      if (!connecting.has(id)) set((s) => ({ states: { ...s.states, [id]: { id, state: 'idle' } } }))
    } catch (err) {
      set({ notice: friendlyError(err, t('断开连接失败')) })
    }
  },

  forgetSecret: async (id) => {
    try {
      await call('target.forgetSecret', { id })
      set({ notice: t('已删除本机保存的密码/口令') })
      // 刷新"已保存密码"标记，下次连接重新弹框。
      void get().load()
    } catch (err) {
      set({ notice: friendlyError(err, t('忘记已保存的密码失败')) })
    }
  },

  respondHostKey: async (promptId, accept) => {
    set((s) => ({ prompts: s.prompts.filter((item) => item.promptId !== promptId) }))
    try {
      await call('hostKey.respond', { promptId, accept })
      if (!accept) set({ notice: t('已拒绝该主机指纹，连接已取消') })
    } catch (err) {
      set({ notice: friendlyError(err, t('回应主机指纹失败')) })
    }
  },

  markErrorsSeen: () => {
    set((s) => {
      const seen = { ...s.seenErrors }
      for (const [id, status] of Object.entries(s.states)) {
        if (status.state === 'error') seen[id] = status.detail ?? ''
      }
      return { seenErrors: seen }
    })
  },

  dismissSidebarError: (id) => set((s) => ({ dismissedSidebarErrors: { ...s.dismissedSidebarErrors, [id]: true } })),
  dismissNotice: () => set({ notice: null }),
}))

function allowsStartup(target: Target): boolean {
  return !isTargetDisabled(target) && (target.kind !== 'ssh' || target.autoConnectOnStartup !== false)
}

function applyEnabled(id: string, enabled: boolean): void {
  const resumeLocal = enabled && id === LOCAL_TARGET.id && isTargetDisabled(useTargets.getState().targets.find((item) => item.id === id))
  if (!enabled) {
    startupQueue.delete(id)
    connecting.delete(id)
  }
  useTargets.setState((state) => {
    const index = state.targets.findIndex((target) => target.id === id)
    const target = state.targets[index]
    if (!target || (target.enabled !== false) === enabled) return state
    const targets = [...state.targets]
    targets[index] = { ...target, enabled }
    const selected = targets.find((item) => item.id === state.selectedId)
    const selectedId = isTargetDisabled(selected) ? fallbackTarget(targets, state.states) : state.selectedId
    return enabled ? { targets, selectedId } : {
      targets, selectedId,
      states: { ...state.states, [id]: { id, state: 'idle' } },
      connectErrors: omitKey(state.connectErrors, id),
      dismissedSidebarErrors: omitKey(state.dismissedSidebarErrors, id),
      seenErrors: omitKey(state.seenErrors, id),
    }
  })
  // 本机没有单独的连接按钮。其他窗口重新启用时也要恢复，不切走当前远程主机。
  if (resumeLocal) void useTargets.getState().connect(id)
}

function upsertTarget(targets: Target[], target: SshTarget | DirectTarget): Target[] {
  const index = targets.findIndex((item) => item.id === target.id)
  if (index < 0) return [...targets, target]
  const next = [...targets]
  const previous = targets[index]
  // targets.save / enableDirect 的返回不带 hasSavedSecret（只有 targets.list 附带），沿用旧值以免误弹密码框。
  next[index] =
    target.kind === 'ssh' && target.hasSavedSecret === undefined && previous?.kind === 'ssh' &&
    previous.hasSavedSecret !== undefined
      ? { ...target, hasSavedSecret: previous.hasSavedSecret }
      : target
  return next
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return record
  const next = { ...record }
  delete next[key]
  return next
}
