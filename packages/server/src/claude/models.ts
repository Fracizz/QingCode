import { scalarText, type Json } from '../agentV2'

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number]

/** 别名：交给 Claude 自己解析为账号当前默认模型。 */
export const DEFAULT_MODEL = 'default'

const ALIAS_NOTE = '别名，由 Claude 自身配置解析'

/** Claude Code 官方文档列出的模型别名；没拿到 SDK 真实列表时只展示这六个。 */
const STATIC_ALIASES: { id: string; displayName: string; description: string }[] = [
  { id: DEFAULT_MODEL, displayName: '账号默认', description: '使用账号当前默认模型' },
  { id: 'sonnet', displayName: 'Sonnet', description: '速度与能力均衡，适合日常编码' },
  { id: 'opus', displayName: 'Opus', description: '能力最强，适合复杂编码与长任务' },
  { id: 'haiku', displayName: 'Haiku', description: '最轻量，适合快速、简单任务' },
  { id: 'sonnet[1m]', displayName: 'Sonnet (1M)', description: '100 万 token 上下文' },
  { id: 'opusplan', displayName: 'Opus Plan', description: '规划用 Opus、执行用 Sonnet' },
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
  displayName: string
  description: string
  isDefault: boolean
  efforts: Json[]
}): Json {
  return {
    id: fields.id,
    model: fields.id,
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
    // Claude 没有 Codex 的 serviceTier 概念；supportsFastMode 也不映射到它。
    serviceTiers: [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: fields.isDefault,
  }
}

export function staticModelList(): Json {
  const efforts = effortOptions([...CLAUDE_EFFORTS])
  return {
    data: STATIC_ALIASES.map((alias, index) =>
      v2Model({
        id: alias.id,
        displayName: alias.displayName,
        description: `${ALIAS_NOTE}；${alias.description}`,
        isDefault: index === 0,
        efforts,
      }),
    ),
    nextCursor: null,
  }
}
