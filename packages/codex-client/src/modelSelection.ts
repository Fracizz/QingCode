import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { isRecord } from '../../protocol/src/guards'
import type { AgentKind } from '../../protocol/src/messages'
import type { TurnOverrides } from './api'
import { localizeModelSpeedDescription, modelDisplayFields } from './modelText'
import type { ThreadModelPrefs } from './threadModel'

export type ModelOption = {
  id: string
  model: string
  resolvedModel?: string
  aliasFallback?: boolean
  /** Claude 快速模式：false 为明确不支持，缺省为目录未提供（别名表、旧缓存）。 */
  supportsFastMode?: boolean
  displayName: string
  description: string
  hidden: boolean
  isDefault: boolean
  efforts: { value: string; description: string }[]
  defaultEffort: string | null
  serviceTiers: { id: string; name: string; description: string }[]
  imageInput?: boolean
}

export const EMPTY_MODEL_PREFS: ThreadModelPrefs = { model: null, effort: null, serviceTier: null }

// 后侧闪电在交叠处留白，小尺寸下也能分清两道轮廓。
export const ULTRAFAST_BOLT_PATH = 'M11 6V2L3 11h4l-2 8 4-4M17 3 9 13h6l-2 8 10-11h-6z'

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
      ...(entry.aliasFallback === true ? { aliasFallback: true } : {}),
      ...(agent === 'claude' && typeof entry.supportsFastMode === 'boolean' ? { supportsFastMode: entry.supportsFastMode } : {}),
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

/** Claude SDK 对话开启快速模式前的费用提示，两端共用。 */
export function claudeFastModeNotice() {
  return t('快速模式可能额外计费，不计入套餐额度。之后的新对话会沿用此选择。')
}

/** 协议用 null 表示标准速度，其他选项保留目标模型返回的原始 ID。 */
export function modelSpeedOptions(agent: AgentKind, model: ModelOption | undefined) {
  if (!AGENT_CAPABILITIES[agent].serviceTiers || !model?.serviceTiers.length) return []
  return [
    { id: null, label: t('标准'), description: '', boltCount: 0 },
    ...model.serviceTiers.map(({ id, name, description }) => {
      const names = [id, name].map((value) => value.toLowerCase().replace(/[ _-]/g, ''))
      const ultraFast = names.includes('ultrafast')
      let label = name || id
      if (ultraFast) label = t('超快')
      else if (names.includes('fast') || names.includes('priority')) label = t('快速')
      return { id, label, description: agent === 'claude' ? claudeFastModeNotice() : localizeModelSpeedDescription(description), boltCount: ultraFast ? 2 : 1 }
    }),
  ]
}

export type ResolvedSelection = {
  model: ModelOption | undefined
  effort: string | null
  serviceTier: string | null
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
  // 旧版快速开关迁移为 priority；部分旧目录用 fast 或自定义 ID 表示同一档位。
  const tiers = model?.serviceTiers ?? []
  const tier = tiers.find((item) => item.id === prefs.serviceTier) ??
    (prefs.serviceTier === 'priority' ? tiers.find((item) => /^(fast|flex-fast)$/i.test(item.id) || /^fast$/i.test(item.name)) : undefined)
  return { model, effort, serviceTier: tier?.id ?? null }
}

export function modelTurnOverrides(selection: ResolvedSelection): TurnOverrides {
  if (!selection.model) return {}
  return {
    model: selection.model.model,
    ...(selection.effort ? { effort: selection.effort } : {}),
    ...(selection.model.serviceTiers.length ? { serviceTier: selection.serviceTier } : {}),
  }
}

/** Claude 和 pi 未显式选择的模型与强度沿用 Agent 自身配置。 */
export function modelOverridesFor(
  agent: AgentKind,
  models: readonly ModelOption[],
  prefs: ThreadModelPrefs = EMPTY_MODEL_PREFS,
): TurnOverrides {
  const selection = resolveModelSelection(models, prefs)
  if (!selection.model) return {}
  if (agent === 'codex') return modelTurnOverrides(selection)
  // 换到不支持快速模式的模型时也要明确恢复标准速度，否则目标会话仍保留快速设置。
  const speed = AGENT_CAPABILITIES[agent].serviceTiers && (selection.model.serviceTiers.length || prefs.serviceTier)
  return {
    ...(prefs.model ? { model: selection.model.model } : {}),
    ...(prefs.effort && selection.effort ? { effort: selection.effort } : {}),
    ...(speed ? { serviceTier: selection.serviceTier } : {}),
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
        serviceTier: 'serviceTier' in entry ? text(entry.serviceTier) || null : entry.fast === true ? 'priority' : null,
        ...parseSeen(entry.seen),
      }
    }
    return result
  } catch {
    return {}
  }
}

/** 会话记录里的 seen（写入时会话历史的配置），见 @qn/codex-client 的 ThreadModelPrefs。 */
function parseSeen(value: unknown): Pick<ThreadModelPrefs, 'seen'> {
  if (!isRecord(value)) return {}
  const seen = {
    model: text(value.model) || null,
    effort: text(value.effort) || null,
    ...('serviceTier' in value ? { serviceTier: text(value.serviceTier) || null } : {}),
  }
  return { seen }
}
