import { isAgentKind } from '@qn/protocol'
import type { AppSettingsPatch, DefaultAgents } from './backendApi'

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

export function sanitizeDefaultAgents(value: unknown): DefaultAgents {
  const defaults: DefaultAgents = Object.create(null)
  for (const [id, agent] of Object.entries(sanitizeDefaultAgentsPatch(value))) {
    if (isAgentKind(agent)) defaults[id] = agent
  }
  return defaults
}

export function sanitizeDefaultAgentsPatch(value: unknown): NonNullable<AppSettingsPatch['defaultAgents']> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, agent]) =>
    id.length > 0 && id.length <= 256 && !id.includes('\0') && !forbiddenKeys.has(id) &&
    (agent === null || isAgentKind(agent)),
  ))
}

export function readDefaultAgents(value: unknown, legacy: unknown): DefaultAgents {
  // 旧全局值迁移到本机。新格式即使为空，也不能恢复已经清除的默认项。
  return sanitizeDefaultAgents(value === undefined ? { local: legacy } : value)
}
