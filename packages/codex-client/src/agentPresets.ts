import { isAgentKind, type AgentKind } from '../../protocol/src/messages'
import { sessionAccessOptions, type SessionAccessMode } from './accessModes'
import type { ModelOption } from './modelSelection'

export type AgentPreset = {
  id: string
  name: string
  agent: AgentKind
  model: string | null
  effort: string | null
  accessMode: SessionAccessMode
}

export type AgentPresets = Record<string, AgentPreset[]>

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function field(value: unknown, length: number): string | null {
  return typeof value === 'string' && value.trim() && value.trim().length <= length ? value.trim() : null
}

/** 只保存界面可应用的偏好，不接收账号、路径或任意原生配置。 */
export function sanitizeAgentPresets(raw: unknown, { keepEmpty = false } = {}): AgentPresets | undefined {
  const out: AgentPresets = Object.create(null)
  for (const [targetId, input] of Object.entries(record(raw) ?? {})) {
    if (!targetId || !Array.isArray(input)) continue
    const ids = new Set<string>()
    const presets: AgentPreset[] = []
    for (const item of input) {
      const value = record(item)
      if (!value || !isAgentKind(value.agent)) continue
      const id = field(value.id, 64)
      const name = field(value.name, 64)
      if (!id || !name || ids.has(id)) continue
      const model = field(value.model, 256)
      if ((value.model != null && !model) || (value.effort != null && (!model || !field(value.effort, 48)))) continue
      const accessMode = value.accessMode === 'default' ? 'default'
        : sessionAccessOptions(value.agent).find((option) => option.mode === value.accessMode)?.mode
      if (!accessMode) continue
      ids.add(id)
      presets.push({ id, name, agent: value.agent, model, effort: field(value.effort, 48), accessMode })
    }
    if (presets.length || (keepEmpty && input.length === 0)) out[targetId] = presets
  }
  return Object.keys(out).length ? out : undefined
}

export function agentPresetModelAvailable(preset: AgentPreset, models: readonly ModelOption[]): boolean {
  if (!preset.model) return true
  const model = models.find((option) => option.model === preset.model)
  return !!model && (!preset.effort || model.efforts.some(({ value }) => value === preset.effort))
}
