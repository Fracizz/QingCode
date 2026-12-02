import {
  EMPTY_MODEL_PREFS, getLocale, historyModelPrefs, localizeModelDescription, reconcileThreadPrefs, t, translateMessage,
  type ModelOption, type ResolvedSelection, type SavedThreadConfig, type ThreadModelPrefs as ModelPrefs,
} from '@qn/codex-client'
import type { AgentKind } from './types'

export {
  modelOverridesFor as overridesFor, parseModelPrefs as parsePrefs,
  resolveModelSelection as resolveSelection, toModelOptions,
  type ModelOption, type ResolvedSelection, type ThreadModelPrefs as ModelPrefs,
} from '@qn/codex-client'
export const EMPTY_PREFS = EMPTY_MODEL_PREFS

export type ModelList = { models: ModelOption[]; loading: boolean; error: string | null; loadedAt?: number }

/** 当前选中的隐藏模型仍可见，避免选择结果从模型列表消失。 */
export function visibleModels(models: readonly ModelOption[], selected?: string | null, query = ''): ModelOption[] {
  const visible = models.filter((model) => !model.hidden || model.model === selected)
  const term = query.trim().toLowerCase()
  if (!term) return visible
  return visible.filter((model) =>
    [translateMessage(model.displayName), model.model, model.resolvedModel, model.description, localizeModelDescription(model.description)]
      .some((value) => value?.toLowerCase().includes(term)),
  )
}

const EFFORT_LABELS: Record<string, string> = {
  // i18n-ignore: 同一原文在关闭按钮上译作 Close，这里按语言单独取值
  none: getLocale() === 'en' ? 'Off' : '关闭',
  // i18n-ignore: 同上
  off: getLocale() === 'en' ? 'Off' : '关闭',
  minimal: t('最低'),
  low: t('低'),
  medium: t('中'),
  high: t('高'),
  xhigh: t('超高'),
  max: t('极高'),
  ultra: t('极致'),
}

export { effortHint } from '@qn/codex-client'

export function effortLabel(effort: string | null | undefined): string {
  if (!effort) return ''
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

export function triggerLabel(selection: ResolvedSelection): string {
  if (!selection.model) return ''
  // Claude 的默认模型名由 daemon 以中文给出。
  return [translateMessage(selection.model.displayName), effortLabel(selection.effort)].filter(Boolean).join(' · ')
}

/** 换模型时，旧强度若不被新模型支持就清掉，交给 resolveSelection 回落默认。 */
export function pickModel(models: readonly ModelOption[], prefs: ModelPrefs, model: string): ModelPrefs {
  const option = models.find((item) => item.model === model)
  const keepEffort = !prefs.effort || !option || option.efforts.some((item) => item.value === prefs.effort)
  return { ...prefs, model, ...(keepEffort ? {} : { effort: null }) }
}

// 每个会话一条记录；只保留最近改动/发送过的会话，避免本地存储无限增长。
const THREAD_PREFS_LIMIT = 500

/** 会话自己的模型选择与 agent 默认存在同一张表里，用 `#threadId` 后缀区分。 */
export const threadPrefsKey = (sessionId: string, threadId: string) => `${sessionId}#${threadId}`

export type { SavedThreadConfig } from '@qn/codex-client'

/**
 * 当前会话生效的偏好：本机对该会话的记录（另一端用别的模型发过消息时改用历史）> 会话历史里的配置 > agent 默认。
 */
export function prefsFor(
  table: Record<string, ModelPrefs>,
  agent: AgentKind,
  sessionId: string,
  threadId: string | null,
  models: readonly ModelOption[] = [],
  saved?: SavedThreadConfig,
): ModelPrefs {
  // 新会话默认按 agent 记，不分主机；旧版本按会话键（agent + 目标）存的默认仅作回落。
  const base = { ...EMPTY_PREFS, ...(table[agent] ?? table[sessionId]) }
  delete base.seen
  if (!threadId) return base
  const own = table[threadPrefsKey(sessionId, threadId)]
  if (own) return reconcileThreadPrefs(agent, models, own, saved) ?? own
  // 本机没动过的会话（多半是电脑端开的）：Claude / pi 不把本机默认的强度借给它，发送时不带强度覆盖，免得改写电脑端的设置。
  const fromHistory = historyModelPrefs(agent, models, agent === 'codex' ? base : { ...base, effort: null }, saved)
  if (fromHistory) return fromHistory
  // 历史还没给出模型（如电脑端刚开、尚无回复）：不套用本机默认，让发送沿用该会话在 Agent 一侧的配置。
  return agent === 'codex' ? base : { ...EMPTY_PREFS }
}

/** 写入会话记录并挪到末尾（最近使用）；会话记录超出上限时丢弃最早的，agent 默认不受影响。 */
export function putThreadPrefs(table: Record<string, ModelPrefs>, key: string, prefs: ModelPrefs): Record<string, ModelPrefs> {
  const entries = Object.entries(table).filter(([item]) => item !== key)
  entries.push([key, { ...prefs }])
  const threads = entries.filter(([item]) => item.includes('#'))
  const drop = new Set(threads.slice(0, Math.max(0, threads.length - THREAD_PREFS_LIMIT)).map(([item]) => item))
  return Object.fromEntries(entries.filter(([item]) => !drop.has(item)))
}
