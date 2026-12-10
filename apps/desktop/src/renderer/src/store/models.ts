import { t, translateMessage, type AgentPreset } from '@qn/codex-client'
import { create } from 'zustand'
import { historyModelPrefs, listModels, modelOverridesFor, reconcileThreadPrefs, type CodexRpcLike, type SavedThreadConfig, type TurnOverrides } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { sessionKey } from '../lib/agents'
import {
  EMPTY_PREFS,
  parsePrefs,
  toModelOptions,
  type ModelOption,
  type ModelPrefs,
} from '../lib/models'
import { modalityTable, type ModalityTable } from '../features/composer/images'

const PREFS_KEY = 'qn-model-prefs'
const THREAD_PREFS_KEY = 'qn-thread-model-prefs'
// 每个会话一条记录；只保留最近改动/发送过的会话，避免本地存储无限增长。
const THREAD_PREFS_LIMIT = 500

type ModelList = {
  models: ModelOption[]
  loading: boolean
  error: string | null
  loadedAt?: number
  startedAt?: number
  /** 同一次 model/list 结果里的输入模态（发图判断用），避免图片能力检测再单独请求一次。 */
  modalities?: ModalityTable
}

// pi 等 Agent 在会话进程启动前返回空列表（不为取列表而起进程），空列表隔一段时间允许重取。
const EMPTY_RETRY_MS = 15_000
// 强制刷新与刚发出的请求合并：同一次渲染里选择器和图片能力检测会先后触发加载。
const FORCE_MERGE_MS = 2_000
const modelLoads = new Map<string, Promise<void>>()

type ModelsState = {
  /** 按 sessionKey（agent + 目标）缓存：不同目标上的 Codex 版本可能给出不同模型。 */
  lists: Record<string, ModelList>
  /**
   * 新会话的默认偏好，按 agent 记录最近一次确认发送的配置；
   * 换目标后仍沿用同一模型（目标上没有该模型时自动回落默认）。
   * 也是还没有单独记录的旧会话的回落值。
   */
  prefs: Record<string, ModelPrefs>
  /** 当前新会话里尚未发送的选择，离开草稿时丢弃。 */
  draftPrefs: Partial<Record<AgentKind, ModelPrefs>>
  draftPreset?: { targetId: string; preset: AgentPreset }
  /** 已有会话各自的选择，键见 threadPrefsKey；会话之间互不影响。 */
  threadPrefs: Record<string, ModelPrefs>
  /** refresh：用户在目标机改了模型配置后手动刷新，pi 会换新进程重读配置，其余 Agent 等同强制重取。 */
  load: (targetId: string, agent: AgentKind, rpc: CodexRpcLike, force?: boolean, refresh?: boolean) => Promise<void>
  /** 丢弃缓存的列表（如配置目录切换后），下次 load 重新请求。 */
  invalidate: (targetId: string, agent: AgentKind) => void
  /** 用户手动改选只写入当前会话或草稿。 */
  setPrefs: (agent: AgentKind, patch: Partial<ModelPrefs>, scope?: PrefsScope) => void
  applyDraftPreset: (preset: AgentPreset, targetId: string) => void
  clearDraftPrefs: () => void
  /** 把发送时实际使用的选择记到会话上，之后改默认不会再影响它。 */
  rememberThreadPrefs: (targetId: string, agent: AgentKind, threadId: string, prefs: ModelPrefs) => void
  /** 确认发送后更新新会话默认，并记下已发送的配置以便与历史对照。 */
  markThreadSent: (targetId: string, agent: AgentKind, threadId: string, sent: ModelPrefs, config?: ModelPrefs['seen']) => void
  /** 打开历史会话时，本机还没有记录就用会话历史里的配置；已有记录时只在另一端换过模型后改用历史。 */
  seedFromHistory: (targetId: string, agent: AgentKind, threadId: string, saved: SavedThreadConfig | undefined) => void
}

/** saved：当前会话历史里的配置，改选时记为 seen。 */
export type PrefsScope = { targetId: string; threadId: string | null; saved?: SavedThreadConfig }

export const threadPrefsKey = (targetId: string, agent: AgentKind, threadId: string) =>
  `${sessionKey(targetId, agent)}#${threadId}`

const readPrefs = (key: string): Record<string, ModelPrefs> => {
  try {
    return parsePrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(key))
  } catch {
    return {}
  }
}

const writePrefs = (key: string, value: Record<string, ModelPrefs>) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 存储不可用只影响下次启动的默认选择。
  }
}

/** 写入并挪到末尾（最近使用），超出上限时丢弃最早的记录。 */
function putThreadPrefs(table: Record<string, ModelPrefs>, key: string, prefs: ModelPrefs): Record<string, ModelPrefs> {
  const entries = Object.entries(table).filter(([item]) => item !== key)
  entries.push([key, prefs])
  return Object.fromEntries(entries.slice(-THREAD_PREFS_LIMIT))
}

/** 当前会话生效的偏好：会话自己的记录优先，没有则用 agent 默认（历史里的配置由 seedFromHistory 先落成记录）。 */
export function prefsFor(
  state: Pick<ModelsState, 'prefs' | 'threadPrefs' | 'draftPrefs'>,
  targetId: string | null,
  agent: AgentKind,
  threadId: string | null,
): ModelPrefs {
  const own = threadId
    ? (targetId ? state.threadPrefs[threadPrefsKey(targetId, agent, threadId)] : undefined)
    : state.draftPrefs[agent]
  if (own) return own
  // 已有会话没有本机记录（多半是手机端开的，历史尚未给出模型）：Claude / pi 不套用本机默认，发送时沿用会话自身配置。
  if (threadId && agent !== 'codex') return EMPTY_PREFS
  return state.prefs[agent] ?? EMPTY_PREFS
}

export type { SavedThreadConfig } from '@qn/codex-client'
export { matchModelOption } from '@qn/codex-client'

/**
 * 会话历史里的模型与强度 → 偏好；模型列表还没加载时返回 null，等列表就绪后再落记录。
 * 规则见 @qn/codex-client 的 historyModelPrefs（Codex 强度为 null 沿用模型默认，快速档按服务档位恢复）。
 */
export function historyPrefs(
  state: Pick<ModelsState, 'prefs'>,
  agent: AgentKind,
  saved: SavedThreadConfig | undefined,
  models: readonly ModelOption[],
): ModelPrefs | null {
  // Claude / pi 历史没有强度时不借用本机默认强度，免得发送时改写另一端的设置。
  const base = { ...EMPTY_PREFS, ...state.prefs[agent] }
  return historyModelPrefs(agent, models, agent === 'codex' ? base : { ...base, effort: null }, saved)
}

const samePrefs = (a: ModelPrefs | undefined, b: ModelPrefs) =>
  a !== undefined && a.model === b.model && a.effort === b.effort && a.serviceTier === b.serviceTier &&
  a.seen?.model === b.seen?.model && a.seen?.effort === b.seen?.effort && a.seen?.serviceTier === b.seen?.serviceTier

export const useModels = create<ModelsState>((set, get) => ({
  lists: {},
  prefs: readPrefs(PREFS_KEY),
  draftPrefs: {},
  threadPrefs: readPrefs(THREAD_PREFS_KEY),

  load: (targetId, agent, rpc, force = false, refresh = false) => {
    if (refresh) force = true
    const key = sessionKey(targetId, agent)
    const current = get().lists[key]
    const staleEmpty =
      current !== undefined && current.models.length === 0 && Date.now() - (current.loadedAt ?? 0) > EMPTY_RETRY_MS
    if (!force && current && !current.loading && !current.error && !staleEmpty) return Promise.resolve()
    // pi/Claude 会话刚启动时的强制刷新必须重新请求（之前的请求可能还在返回启动前的空列表或别名表）。
    // 手动刷新会重启 pi 空闲进程，不能并入已在途的普通读取。
    if (current?.loading && !refresh && (!force || (agent === 'codex' && Date.now() - (current.startedAt ?? 0) < FORCE_MERGE_MS))) {
      return modelLoads.get(key) ?? Promise.resolve()
    }
    const pending: ModelList = { models: current?.models ?? [], modalities: current?.modalities, loading: true, error: null, startedAt: Date.now() }
    set((state) => ({
      lists: { ...state.lists, [key]: pending },
    }))
    // 会话启动前发出的空列表请求，可能比启动后的刷新更晚返回。
    const finish = (result: ModelList) => set((state) => state.lists[key] === pending
      ? { lists: { ...state.lists, [key]: result } }
      : state)
    const task = (async () => {
      try {
        const raw = await listModels(rpc, { refresh: refresh && agent === 'pi' })
        finish({ models: toModelOptions(raw, agent), modalities: modalityTable(raw), loading: false, error: null, loadedAt: Date.now() })
      } catch (err) {
        const error = err instanceof Error ? translateMessage(err.message) : t('加载模型列表失败')
        // 失败也记下时间并给出空模态表（按"未声明"允许发图），避免图片能力检测反复重试。
        finish({ models: pending.models, modalities: pending.modalities ?? { models: {}, defaultModel: null }, loading: false, error, loadedAt: Date.now() })
      }
    })().finally(() => { if (modelLoads.get(key) === task) modelLoads.delete(key) })
    modelLoads.set(key, task)
    return task
  },

  invalidate: (targetId, agent) => {
    const key = sessionKey(targetId, agent)
    if (!get().lists[key]) return
    set((state) => {
      const { [key]: _removed, ...lists } = state.lists
      return { lists }
    })
  },

  setPrefs: (agent, patch, scope) => {
    const state = get()
    const next = { ...prefsFor(state, scope?.targetId ?? null, agent, scope?.threadId ?? null), ...patch }
    if (scope?.threadId) {
      // 记下改选时会话历史的配置；之后历史变了才说明是另一端换过模型。
      const saved = scope.saved
      if (!next.seen && saved) next.seen = { ...saved }
      state.rememberThreadPrefs(scope.targetId, agent, scope.threadId, next)
    } else {
      set({ draftPrefs: { ...state.draftPrefs, [agent]: next },
        ...(state.draftPreset?.preset.agent === agent ? { draftPreset: undefined } : {}) })
    }
  },

  applyDraftPreset: (preset, targetId) => set((state) => ({
    draftPrefs: { ...state.draftPrefs, [preset.agent]: { model: preset.model, effort: preset.effort, serviceTier: null } },
    draftPreset: { targetId, preset },
  })),

  clearDraftPrefs: () => set((state) => Object.keys(state.draftPrefs).length ? { draftPrefs: {}, draftPreset: undefined } : state),

  rememberThreadPrefs: (targetId, agent, threadId, prefs) => {
    const state = get()
    const key = threadPrefsKey(targetId, agent, threadId)
    if (samePrefs(state.threadPrefs[key], prefs)) return
    const threadPrefs = putThreadPrefs(state.threadPrefs, key, { ...prefs })
    set({ threadPrefs })
    writePrefs(THREAD_PREFS_KEY, threadPrefs)
  },

  markThreadSent: (targetId, agent, threadId, sent, config) => {
    const state = get()
    const key = threadPrefsKey(targetId, agent, threadId)
    const own = state.threadPrefs[key]
    const seen = own && config ? { ...own, seen: config } : undefined
    const threadPrefs = seen && !samePrefs(own, seen) ? putThreadPrefs(state.threadPrefs, key, seen) : state.threadPrefs
    const prefs = samePrefs(state.prefs[agent], sent) ? state.prefs : { ...state.prefs, [agent]: sent }
    if (threadPrefs === state.threadPrefs && prefs === state.prefs) return
    set({ threadPrefs, prefs })
    if (threadPrefs !== state.threadPrefs) writePrefs(THREAD_PREFS_KEY, threadPrefs)
    if (prefs !== state.prefs) writePrefs(PREFS_KEY, prefs)
  },

  seedFromHistory: (targetId, agent, threadId, saved) => {
    const state = get()
    const models = state.lists[sessionKey(targetId, agent)]?.models ?? []
    const own = state.threadPrefs[threadPrefsKey(targetId, agent, threadId)]
    // 已有本机记录时对照历史：另一端用别的模型发过消息就改用历史，否则保持本机选择。
    const prefs = own ? reconcileThreadPrefs(agent, models, own, saved) : historyPrefs(state, agent, saved, models)
    if (prefs) state.rememberThreadPrefs(targetId, agent, threadId, prefs)
  },
}))

/** 发送时读取当前选择对应的 turn/start 覆盖项；threadId 为 null 表示草稿（新会话）。 */
export function overridesFor(targetId: string, agent: AgentKind, threadId: string | null = null, selected?: ModelPrefs): TurnOverrides {
  const state = useModels.getState()
  const models = state.lists[sessionKey(targetId, agent)]?.models ?? []
  const prefs = selected ?? prefsFor(state, targetId, agent, threadId)
  return modelOverridesFor(agent, models, prefs)
}
