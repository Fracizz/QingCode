import type { CodexPluginInventory } from '@qn/protocol'
import { AgentHostError } from './agentHost'
import { asRecord, isRecord } from './agentV2'

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function projectCodexPluginInventory(raw: unknown): CodexPluginInventory {
  const result = asRecord(raw)
  if (!result || !Array.isArray(result.marketplaces)) {
    throw new AgentHostError('agent_rpc_failed', 'Codex 返回了无法读取的插件列表')
  }
  const plugins = new Map<string, CodexPluginInventory['plugins'][number]>()
  let partial = Array.isArray(result.marketplaceLoadErrors) && result.marketplaceLoadErrors.length > 0
  // 来源地址、路径和加载错误可能含凭据。只传界面需要的名称、字段和来源类型。
  for (const entry of result.marketplaces) {
    if (!isRecord(entry) || !Array.isArray(entry.plugins)) {
      partial = true
      continue
    }
    const marketplace = text(asRecord(entry.interface)?.displayName) ?? text(entry.name) ?? ''
    for (const plugin of entry.plugins) {
      if (!isRecord(plugin)) {
        partial = true
        continue
      }
      if (plugin.installed !== true) continue
      if (typeof plugin.id !== 'string' || !plugin.id.trim() || plugins.has(plugin.id)) continue
      const source = asRecord(plugin.source)?.type
      const name = text(asRecord(plugin.interface)?.displayName) ?? text(plugin.name) ?? text(plugin.id) ?? ''
      plugins.set(plugin.id, {
        id: plugin.id,
        name,
        marketplace,
        version: text(plugin.localVersion) ?? text(plugin.version),
        enabled: typeof plugin.enabled === 'boolean' ? plugin.enabled : null,
        source: source === 'local' || source === 'git' || source === 'npm' || source === 'remote' ? source : null,
      })
    }
  }
  return { plugins: [...plugins.values()], partial }
}
