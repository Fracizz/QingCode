/**
 * Claude 模型/推理强度 → Codex v2 model/list 与 turn/start 覆盖项的纯映射。
 * 模型 id 一律原样交给 Claude 自身解析（别名或 SDK 的 ModelInfo.value）；这里不读取账号/
 * 环境配置。Claude 快速模式复用 serviceTier 字段传递，档位 ID 固定为 fast。
 */
import { asRecord, scalarText, type Json } from '../agentV2'
import { claudeModelVersion } from './recentModels'

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number]

/** 别名：交给 Claude 自己解析为账号当前默认模型。 */
export const DEFAULT_MODEL = 'default'

export interface ClaudeSettings {
  /** null = 不覆盖，沿用 Claude 自身配置。 */
  model: string | null
  effort: ClaudeEffort | null
  /** 仅在用户为会话选择快速模式时为 true。SDK 默认不启用，也不沿用终端里的 /fast。 */
  fastMode?: boolean
}

/** 快速模式在 v2 serviceTiers / serviceTier 里的档位 ID。 */
export const FAST_TIER = 'fast'

export const NO_OVERRIDES: ClaudeSettings = { model: null, effort: null }

export interface SettingsDiff {
  model?: string | null
  effort?: ClaudeEffort | null
  fastMode?: boolean
}

export interface QueryOverrides {
  model?: string
  effort?: ClaudeEffort
  settings?: { fastMode: true }
}

export interface ThreadModelConfig {
  model: string | null
  reasoningEffort: string | null
}

const ALIAS_NOTE = '别名，由 Claude 自身配置解析'
const RECENT_NOTE = '目标机最近使用的版本'

/** Claude Code 官方文档列出的模型别名（https://code.claude.com/docs/en/model-config）；没拿到 SDK 真实列表时展示。 */
const STATIC_ALIASES: { id: string; displayName: string; description: string }[] = [
  { id: DEFAULT_MODEL, displayName: '账号默认', description: '使用账号当前默认模型' },
  { id: 'sonnet', displayName: 'Sonnet', description: '速度与能力均衡，适合日常编码' },
  { id: 'opus', displayName: 'Opus', description: '能力最强，适合复杂编码与长任务' },
  { id: 'haiku', displayName: 'Haiku', description: '最轻量，适合快速、简单任务' },
  { id: 'fable', displayName: 'Fable', description: '适合最难、耗时最长的任务' },
  { id: 'sonnet[1m]', displayName: 'Sonnet (1M)', description: '100 万 token 上下文' },
  { id: 'opusplan', displayName: 'Opus Plan', description: '规划用 Opus、执行用 Sonnet' },
]

/** 不支持 xhigh 的旧版本。 */
const LEGACY_EFFORTS: readonly ClaudeEffort[] = ['low', 'medium', 'high', 'max']

/**
 * CLI `/model` 菜单里的具体版本，顺序、ID 与强度档位取自 Claude Code 2.1.351。
 * 只在读不到 CLI 模型表且没有缓存时兜底，平时由 modelProbe.ts 读取实际列表。
 */
const KNOWN_VERSIONS: { id: string; efforts?: readonly ClaudeEffort[] }[] = [
  { id: 'claude-opus-5-5' },
  { id: 'claude-fable-5-2' },
  { id: 'claude-sonnet-5-5' },
  { id: 'claude-haiku-5-5' },
  { id: 'claude-fable-5-1' },
  { id: 'claude-haiku-4-5-20251001', efforts: [] },
  { id: 'claude-sonnet-5' },
  { id: 'claude-opus-5' },
  { id: 'claude-fable-5' },
  { id: 'claude-opus-4-8' },
  { id: 'claude-opus-4-7' },
  { id: 'claude-opus-4-6', efforts: LEGACY_EFFORTS },
  { id: 'claude-sonnet-4-6', efforts: LEGACY_EFFORTS },
]

export function isEffort(value: unknown): value is ClaudeEffort {
  return typeof value === 'string' && (CLAUDE_EFFORTS as readonly string[]).includes(value)
}

/** SDK 的 EffortLevel 与 v2 ReasoningEffort 同为字符串，按 v2 字段名原样给出。 */
export function effortOptions(levels: unknown): Json[] {
  return (Array.isArray(levels) ? levels : [])
    .filter(isEffort)
    .map((reasoningEffort) => ({ reasoningEffort, description: '' }))
}

function defaultEffort(options: Json[]): string | null {
  const values = options.map((option) => scalarText(option.reasoningEffort))
  // 没有逐模型默认值时选中档，避免选择器回落到第一档（low）而悄悄降低推理深度。
  return values.includes('medium') ? 'medium' : (values[0] ?? null)
}

/** 按 vendor/codex-protocol/ts/v2/Model.ts 补齐必填字段；缺能力一律为空/ null。 */
function v2Model(fields: {
  id: string
  resolvedModel?: string | null
  displayName: string
  description: string
  isDefault: boolean
  efforts: Json[]
  supportsFastMode?: boolean
}): Json {
  return {
    id: fields.id,
    model: fields.id,
    ...(fields.resolvedModel !== undefined ? { resolvedModel: fields.resolvedModel } : {}),
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName: fields.displayName,
    description: fields.description,
    modelSpecialty: null,
    hidden: false,
    supportedReasoningEfforts: fields.efforts,
    defaultReasoningEffort: defaultEffort(fields.efforts),
    inputModalities: ['text', 'image'],
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    // false 表示 SDK 明确不支持，缺省表示未知（别名表与旧缓存），终端聊天据此决定是否交给 CLI 判断。
    ...(fields.supportsFastMode === undefined ? {} : { supportsFastMode: fields.supportsFastMode }),
    serviceTiers: fields.supportsFastMode ? [{ id: FAST_TIER, name: 'Fast', description: '' }] : [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: fields.isDefault,
  }
}

/**
 * 没有真实模型表时的列表：账号默认、目标机用过但内置表还没收录的版本、内置的具体版本，再到官方别名。
 * 别名解析到哪个版本取决于 CLI 版本、提供方和用户配置，这里不猜；旧目标只接受别名，所以仍保留在末尾。
 */
export function staticModelList(recentModels: readonly string[] = []): Json {
  const row = (id: string, displayName: string, description: string, efforts: readonly ClaudeEffort[] = CLAUDE_EFFORTS): Json => ({
    aliasFallback: true,
    ...v2Model({ id, displayName, description, isDefault: id === DEFAULT_MODEL, efforts: effortOptions(efforts) }),
  })
  const [first, ...aliases] = STATIC_ALIASES.map((alias) =>
    row(alias.id, alias.displayName, `${ALIAS_NOTE}；${alias.description}`))
  const versions = KNOWN_VERSIONS.map(({ id, efforts }) => {
    const version = claudeModelVersion(id)
    const description = STATIC_ALIASES.find((alias) => alias.id === version?.family)?.description ?? ''
    return row(id, version?.displayName ?? id, description, efforts)
  })
  // 按显示名去重：同一版本的 ID 可能带或不带发布日期。
  const known = new Set(versions.map((item) => item.displayName))
  const recent = recentModels
    .map((id) => row(id, claudeModelVersion(id)?.displayName ?? id, RECENT_NOTE))
    .filter((item) => !known.has(item.displayName))
  return { data: [first, ...recent, ...versions, ...aliases], nextCursor: null }
}

/** Query.supportedModels() 的结果 → v2 model/list；没有有效条目时返回 null 让调用方回退别名。 */
export function supportedModelList(infos: unknown): Json | null {
  const entries = Array.isArray(infos) ? infos : []
  const hasDefault = entries.some((entry) => scalarText(asRecord(entry)?.value) === DEFAULT_MODEL)
  const data: Json[] = []
  let assignedDefault = hasDefault
  for (const raw of entries) {
    const info = asRecord(raw)
    const id = scalarText(info?.value)
    if (!info || !id) continue
    const levels = Array.isArray(info.supportedEffortLevels)
      ? info.supportedEffortLevels
      : info.supportsEffort === true
        ? [...CLAUDE_EFFORTS]
        : []
    const isDefault = hasDefault ? id === DEFAULT_MODEL : !assignedDefault
    if (isDefault) assignedDefault = true
    // SDK 的显示名用于列表，解析后的完整 ID 单独用于搜索。
    data.push(
      v2Model({
        id,
        resolvedModel: scalarText(info.resolvedModel) || null,
        displayName: scalarText(info.displayName) || id,
        description: scalarText(info.description),
        isDefault,
        efforts: effortOptions(levels),
        supportsFastMode: info.supportsFastMode === true,
      }),
    )
  }
  return data.length > 0 ? { data, nextCursor: null } : null
}

/**
 * turn/start 的覆盖项是「本次及之后生效」，未给的字段沿用会话当前设置。
 * serviceTier 为 fast 时开启快速模式，null 恢复标准速度，其他值（如 Codex 的 priority）忽略。
 */
export function parseOverrides(params: Json, current: ClaudeSettings = NO_OVERRIDES): ClaudeSettings {
  let model = current.model
  if (typeof params.model === 'string' && params.model.trim()) {
    const value = params.model.trim()
    model = value === DEFAULT_MODEL ? null : value
  } else if (params.model === null) {
    model = null
  }
  const fastMode = params.serviceTier === FAST_TIER || (params.serviceTier !== null && current.fastMode === true)
  return {
    model,
    effort: isEffort(params.effort) ? params.effort : current.effort,
    ...(fastMode ? { fastMode } : {}),
  }
}

/** 已生效设置 → 需要 setModel / applyFlagSettings 补发的差异；null 表示无变化。 */
export function settingsDiff(current: ClaudeSettings, next: ClaudeSettings): SettingsDiff | null {
  const diff: SettingsDiff = {}
  if (next.model !== current.model) diff.model = next.model
  if (next.effort !== current.effort) diff.effort = next.effort
  if (!!next.fastMode !== !!current.fastMode) diff.fastMode = !!next.fastMode
  return Object.keys(diff).length > 0 ? diff : null
}

/** 新 query 的 options.model / options.effort；null 表示不传，由 Claude 自身配置决定。 */
export function queryOverrides(settings: ClaudeSettings): QueryOverrides {
  return {
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.effort ? { effort: settings.effort } : {}),
    ...(settings.fastMode ? { settings: { fastMode: true } } : {}),
  }
}

/** Thread / thread/start / turn/started 等 v2 形状里的当前配置字段。 */
export function threadModelConfig(settings: ClaudeSettings): ThreadModelConfig {
  return { model: settings.model, reasoningEffort: settings.effort }
}
