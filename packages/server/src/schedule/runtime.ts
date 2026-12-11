import path from 'node:path'
import type { AgentKind, ScheduleRuntime } from '@qn/protocol'
import { parseAgentConfigDir } from '../agentHost'
import { WorkspaceError } from '../workspace/index'

export function runtimeConfig(agent: AgentKind, options: ScheduleRuntime): string | undefined {
  if (agent === 'codex') return parseAgentConfigDir(options.codexHome, 'CODEX_HOME')
  if (agent === 'claude') return parseAgentConfigDir(options.claudeConfigDir, 'CLAUDE_CONFIG_DIR')
}

export function runtimePath(agent: AgentKind, options: ScheduleRuntime): string | undefined {
  return (agent === 'codex' ? options.codexPath : agent === 'claude' ? options.claudePath : options.piPath)?.trim() || undefined
}

export function parseScheduleRuntime(agent: AgentKind, value: unknown): ScheduleRuntime {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const options: ScheduleRuntime = {}
  const keys = agent === 'codex' ? ['codexPath', 'codexHome'] as const
    : agent === 'claude' ? ['claudePath', 'claudeConfigDir'] as const : ['piPath'] as const
  for (const key of keys) {
    const item = raw[key]
    if (item === undefined) continue
    if (typeof item !== 'string' || item.length > 1024 || item.includes('\0')) {
      throw new WorkspaceError('params', 'Agent 路径配置无效')
    }
    options[key] = item
  }
  const executable = runtimePath(agent, options)
  if (executable && !path.isAbsolute(executable)) throw new WorkspaceError('params', 'Agent 可执行文件需要绝对路径')
  runtimeConfig(agent, options)
  return options
}
