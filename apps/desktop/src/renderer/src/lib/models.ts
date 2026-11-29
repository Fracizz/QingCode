import { getLocale, localizeModelDescription, translateMessage, type ModelOption, type ResolvedSelection } from '@qn/codex-client'

export {
  EMPTY_MODEL_PREFS as EMPTY_PREFS, modelFastTier as fastTier, modelTurnOverrides as turnOverrides,
  parseModelPrefs as parsePrefs, resolveModelSelection as resolveSelection, toModelOptions,
  type ModelOption, type ResolvedSelection, type ThreadModelPrefs as ModelPrefs,
} from '@qn/codex-client'

/** 搜索：名称、模型 id、描述任一包含关键字（不区分大小写）；隐藏模型只在搜索时出现。 */
export function filterModels(models: ModelOption[], query: string): ModelOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return models.filter((model) => !model.hidden)
  return models.filter((model) =>
    [model.displayName, model.model, model.resolvedModel, model.description, localizeModelDescription(model.description)]
      .some((value) => value?.toLowerCase().includes(q)),
  )
}

// 档位名按语言分两张表而不走词典：“关闭”“高”等单词在别处是另一种英文说法。
const EFFORT_LABELS: Record<string, string> = getLocale() === 'en'
  ? { none: 'Off', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' }
  : {
      none: '关闭', // i18n-ignore: 中文档位名
      off: '关闭', // i18n-ignore: 中文档位名
      minimal: '最低', // i18n-ignore: 中文档位名
      low: '低', // i18n-ignore: 中文档位名
      medium: '中', // i18n-ignore: 中文档位名
      high: '高', // i18n-ignore: 中文档位名
      xhigh: '超高', // i18n-ignore: 中文档位名
      max: '极高', // i18n-ignore: 中文档位名
      ultra: '极致', // i18n-ignore: 中文档位名
    }

export function effortLabel(effort: string | null | undefined): string {
  if (!effort) return ''
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

export { effortHint, localizeModelDescription } from '@qn/codex-client'

export function triggerLabel(selection: ResolvedSelection): string {
  if (!selection.model) return ''
  return [translateMessage(selection.model.displayName), effortLabel(selection.effort)].filter(Boolean).join(' · ')
}

export { contextUsage, formatTokens, type ContextUsage } from '@qn/codex-client'
