import { isRecord } from '../../protocol/src/guards'
import type { AgentKind } from '../../protocol/src/messages'
import type { TurnOverrides } from './api'
import { modelDisplayFields } from './modelText'
import type { ThreadModelPrefs } from './threadModel'

export type ModelOption = {
  id: string
  model: string
  resolvedModel?: string
  displayName: string
  description: string
  hidden: boolean
  isDefault: boolean
  efforts: { value: string; description: string }[]
  defaultEffort: string | null
  serviceTiers: { id: string; name: string; description: string }[]
  imageInput?: boolean
}

export const EMPTY_MODEL_PREFS: ThreadModelPrefs = { model: null, effort: null, fast: false }

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/** 字段缺失的条目直接丢弃，不让坏数据进 UI。 */
export function toModelOptions(raw: unknown, agent?: AgentKind): ModelOption[] {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.data) ? raw.data : []
  const options: ModelOption[] = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const model = text(entry.model) || text(entry.id)
    if (!model) continue
    const efforts = Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
          .filter(isRecord)
          .map((item) => ({ value: text(item.reasoningEffort), description: text(item.description) }))
          .filter((item) => item.value)
      : []
    const serviceTiers = Array.isArray(entry.serviceTiers)
      ? entry.serviceTiers
          .filter(isRecord)
          .map((item) => ({ id: text(item.id), name: text(item.name), description: text(item.description) }))
          .filter((item) => item.id)
      : []
    options.push({
      id: text(entry.id) || model,
      model,
      ...modelDisplayFields(model, entry, agent),
      description: text(entry.description),
      hidden: entry.hidden === true,
      isDefault: entry.isDefault === true,
      efforts,
      defaultEffort: text(entry.defaultReasoningEffort) || null,
      serviceTiers,
      ...(Array.isArray(entry.inputModalities) && entry.inputModalities.length > 0
        ? { imageInput: entry.inputModalities.includes('image') }
        : {}),
    })
  }
  return options
}

/** "快速"档：id/名称里带 fast/priority 的服务档位；没有就认为该模型不支持加速。 */
export function modelFastTier(model: { serviceTiers: readonly { id: string; name: string }[] } | undefined): string | null {
  if (!model) return null
  const tier = model.serviceTiers.find((item) => /fast|priority|flex-fast/i.test(`${item.id} ${item.name}`))
  return tier?.id ?? null
}

export type ResolvedSelection = {
  model: ModelOption | undefined
  effort: string | null
  fastTier: string | null
  fast: boolean
}

/** 偏好里的模型已下线时回落默认模型；强度不被支持时回落模型默认强度。 */
export function resolveModelSelection(models: readonly ModelOption[], prefs: ThreadModelPrefs): ResolvedSelection {
  const model =
    (prefs.model ? models.find((item) => item.model === prefs.model) : undefined) ??
    models.find((item) => item.isDefault) ??
    models.find((item) => !item.hidden) ??
    models[0]
  const supported = model?.efforts.map((item) => item.value) ?? []
  const effort =
    prefs.effort && (supported.length === 0 || supported.includes(prefs.effort))
      ? prefs.effort
      : (model?.defaultEffort ?? supported[0] ?? null)
  const tier = modelFastTier(model)
  return { model, effort, fastTier: tier, fast: prefs.fast && tier !== null }
}

export function modelTurnOverrides(selection: ResolvedSelection): TurnOverrides {
  if (!selection.model) return {}
  return {
    model: selection.model.model,
    ...(selection.effort ? { effort: selection.effort } : {}),
    ...(selection.fastTier ? { serviceTier: selection.fast ? selection.fastTier : null } : {}),
  }
}

/** Claude 和 pi 未显式选择的值沿用 Agent 自身配置，快速档仅适用于 Codex。 */
export function modelOverridesFor(
  agent: AgentKind,
  models: readonly ModelOption[],
  prefs: ThreadModelPrefs = EMPTY_MODEL_PREFS,
): TurnOverrides {
  const selection = resolveModelSelection(models, prefs)
  if (!selection.model) return {}
  if (agent === 'codex') return modelTurnOverrides(selection)
  return {
    ...(prefs.model ? { model: selection.model.model } : {}),
    ...(prefs.effort && selection.effort ? { effort: selection.effort } : {}),
  }
}

/** 偏好表（agent 默认 + 各会话记录）；损坏数据回落为空。 */
export function parseModelPrefs(raw: string | null | undefined): Record<string, ThreadModelPrefs> {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value)) return {}
    const result: Record<string, ThreadModelPrefs> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (!isRecord(entry)) continue
      result[key] = {
        model: text(entry.model) || null,
        effort: text(entry.effort) || null,
        fast: entry.fast === true,
        ...parseSeen(entry.seen),
      }
    }
    return result
  } catch {
    return {}
  }
}

/** 会话记录里的 seen（写入时会话历史的配置），见 @qn/codex-client 的 ThreadModelPrefs。 */
function parseSeen(value: unknown): { seen?: { model: string | null; effort: string | null } } {
  if (!isRecord(value)) return {}
  return { seen: { model: text(value.model) || null, effort: text(value.effort) || null } }
}
