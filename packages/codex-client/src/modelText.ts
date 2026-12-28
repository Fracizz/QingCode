// 模型选择器的说明文案：model/list 只给英文说明，中文界面用这里的译文，英文界面直接显示原文。电脑版与手机版共用。
import { getLocale, t, translateMessage } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import { piModelProvider } from './agentAuth'

const CJK = /[一-鿿]/
const legacyClaudeAlias = /^(?:default|opus(?:plan)?|fable|sonnet|haiku)(?:\[1m\])?$/
const CLAUDE_DEFAULT_MODEL = 'default'
const legacyClaudeName = /^(claude-[a-z0-9][a-z0-9.-]*(?:\[[a-z0-9]+\])?) \((.+)\)$/i

/**
 * 按钮与提示共用名称。隐藏名单只过滤候选列表，当前会话实际使用的模型始终显示名称。
 * 没有解析出模型（列表加载失败或为空）时强度只是本机偏好残留，不显示，免得出现“模型 · 中”。
 */
export function modelPickerLabels(
  selected: { model: string; displayName: string } | undefined,
  effortText: string,
  agent?: AgentKind,
) {
  const effort = selected ? effortText : ''
  const name = selected ? modelPickerName(selected, agent) : t('模型')
  return { name, effort, tooltip: effort ? `${name} · ${effort}` : name }
}

/** 同名 pi 模型可能走不同提供方。把提供方放前面，窄屏截断时也能区分。 */
export function modelPickerName(model: { model: string; displayName: string }, agent?: AgentKind): string {
  const name = translateMessage(model.displayName)
  const provider = agent === 'pi' ? piModelProvider(model.model) : undefined
  return provider ? `${provider} / ${name}` : name
}

const claudeModelId = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i

/**
 * Claude 完整模型 ID → 简短名称，如 claude-opus-5-5 → Opus 5.5。
 * 终端聊天在模型列表加载前只有 CLI 回报的 ID，按钮不能直接露出原始 ID；无法识别时原样返回。
 */
export function claudeModelName(id: string): string {
  const match = claudeModelId.exec(id.trim())
  if (!match) return id
  const [, family = '', major, minor, longContext] = match
  const name = `${family.charAt(0).toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor ? '.' + minor : ''}`
  return longContext ? `${name} (1M)` : name
}

export function modelDisplayFields(model: string, entry: Record<string, unknown>, agent?: AgentKind): {
  displayName: string
  resolvedModel?: string
} {
  let displayName = typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : model
  let resolvedModel = typeof entry.resolvedModel === 'string' ? entry.resolvedModel : ''
  // 旧目标 Server 仍可能把完整 ID 拼进 Claude 官方别名的名称，桌面和手机在读列表时统一兼容。
  if (agent === 'claude' && !Object.hasOwn(entry, 'resolvedModel') && legacyClaudeAlias.test(model)) {
    const [, id, name] = legacyClaudeName.exec(displayName) ?? []
    if (id && name) {
      displayName = name
      resolvedModel = id
    }
  }
  // SDK 给 default 的英文名（如 Default (recommended)）不随界面语言变化，和中文档位拼在一起会中英混排；
  // 统一用本地名称，交给 translateMessage 按语言显示。
  // i18n-ignore: 存原文，显示时由 translateMessage 翻译
  if (agent === 'claude' && model === CLAUDE_DEFAULT_MODEL) displayName = '账号默认'
  return { displayName, ...(resolvedModel ? { resolvedModel } : {}) }
}

const EFFORT_LABELS: Record<string, string> = {
  // i18n-ignore: 同一原文在关闭按钮上译作 Close，这里按语言单独取值
  none: getLocale() === 'en' ? 'Off' : '关闭',
  // i18n-ignore: 同上
  off: getLocale() === 'en' ? 'Off' : '关闭',
  auto: t('自动'),
  minimal: t('最低'),
  low: t('低'),
  medium: t('中'),
  high: t('高'),
  xhigh: t('超高'),
  max: t('极高'),
  ultra: t('极致'),
  persistent: t('持续'),
}

export function effortLabel(effort: string | null | undefined): string {
  if (!effort) return ''
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

/** 中文界面统一用自己的说明，未知档位才回落到服务端原文；英文界面优先显示服务端英文原文。 */
const EFFORT_HINTS: Record<string, string> = {
  none: t('不做额外推理，响应最快'),
  off: t('不做额外推理，响应最快'),
  minimal: t('几乎不推理，适合简单改动'),
  low: t('推理较少，响应快'),
  medium: t('速度与推理深度均衡，适合大多数任务'),
  high: t('推理更深入，适合复杂问题'),
  xhigh: t('推理非常深入，耗时更长'),
  max: t('尽可能深入推理，耗时与额度消耗明显增加'),
  ultra: t('最深推理，最慢、最耗额度'),
  persistent: t('持续处理耗时较长的任务'),
}

export function effortHint(effort: string, fallback = ''): string {
  if (getLocale() === 'en' && fallback && !CJK.test(fallback)) return fallback
  return EFFORT_HINTS[effort] ?? translateMessage(fallback)
}

/** 已知的模型说明原文（小写、去句号）→ 中文。 */
const MODEL_DESCRIPTIONS: Record<string, string> = {
  'fast, go-to model for coding and everyday work': '速度快，日常编码与常规工作的首选', // i18n-ignore: 仅中文界面使用
  'our most capable model for complex coding and professional work': '能力最强，适合复杂编码与专业工作', // i18n-ignore: 仅中文界面使用
}

/** 没有精确译文时按关键词给出中文概括；都不匹配才显示原文（总比空着好）。 */
const MODEL_KEYWORDS: [RegExp, string][] = [
  [/most capable|frontier|flagship|most (intelligent|powerful)/i, '能力最强，适合复杂编码与专业工作'], // i18n-ignore: 仅中文界面使用
  [/cheap|cost|lightweight|small|mini|efficient/i, '更轻量、更省额度，适合简单任务'], // i18n-ignore: 仅中文界面使用
  [/fast|quick|go-to|everyday|low latency/i, '速度快，适合日常编码与常规任务'], // i18n-ignore: 仅中文界面使用
  [/reason|think|deep/i, '擅长深度推理，适合复杂问题'], // i18n-ignore: 仅中文界面使用
  [/codex|coding|agentic/i, '面向编码任务优化'], // i18n-ignore: 仅中文界面使用
]

/** 模型说明本地化：中文界面把英文描述译成中文；英文界面保留原文，只翻译目标服务发来的中文说明。 */
export function localizeModelDescription(text: string): string {
  const raw = text.trim()
  if (getLocale() === 'en') return translateMessage(raw)
  if (!raw || CJK.test(raw)) return raw
  const key = raw.toLowerCase().replace(/[.。]+$/, '').replace(/\s+/g, ' ')
  if (MODEL_DESCRIPTIONS[key]) return MODEL_DESCRIPTIONS[key]
  return MODEL_KEYWORDS.find(([pattern]) => pattern.test(raw))?.[1] ?? raw
}

/** 翻译已知档位说明并保留目录给出的倍率，未识别的说明沿用原文。 */
export function localizeModelSpeedDescription(text: string): string {
  if (getLocale() === 'en') return translateMessage(text)
  const raw = text.trim()
  if (/^the fastest available responses for latency-sensitive work[.!]?$/i.test(raw)) {
    return '响应速度最快，适合对延迟敏感的任务' // i18n-ignore: 仅中文界面使用
  }
  const multiplier = /^(\d+(?:\.\d+)?)\s*[x×]\s+speed,\s*increased usage[.!]?$/i.exec(raw)?.[1]
  return multiplier ? t('{multiplier} 倍速度，用量增加', { multiplier }) : text
}
