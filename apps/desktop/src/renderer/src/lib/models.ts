import { effortHint, effortLabel, localizeModelDescription, translateMessage, type ModelOption, type ResolvedSelection } from '@qn/codex-client'

export {
  EMPTY_MODEL_PREFS as EMPTY_PREFS, modelTurnOverrides as turnOverrides,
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

export { effortHint, effortLabel, localizeModelDescription } from '@qn/codex-client'

export function effortTooltip(value: string, description?: string): string {
  const hint = effortHint(value, description)
  return hint ? `${value} · ${hint}` : value
}

export function triggerLabel(selection: ResolvedSelection): string {
  if (!selection.model) return ''
  return [translateMessage(selection.model.displayName), effortLabel(selection.effort)].filter(Boolean).join(' · ')
}

export { contextUsage, formatTokens, type ContextUsage } from '@qn/codex-client'
