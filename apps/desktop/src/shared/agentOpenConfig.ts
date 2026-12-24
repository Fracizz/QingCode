import { agentSdkSelected, type AgentKind, type ScheduleRuntime, type ServerParams } from '@qn/protocol'

type AgentPreferences = { terminalView?: string; path?: string | null; configDir?: string | null; promptSuggestions?: boolean; backgroundTasks?: boolean }

export function agentRuntime(agent: AgentKind, path?: string, configDir?: string): ScheduleRuntime {
  if (agent === 'codex') return { codexPath: path, codexHome: configDir }
  if (agent === 'claude') return { claudePath: path, claudeConfigDir: configDir }
  return { piPath: path }
}

export function configuredAgentRuntime(agent: AgentKind, preferences: AgentPreferences): ScheduleRuntime {
  const path = preferences.path?.trim() || undefined
  const directory = preferences.configDir?.trim() || undefined
  const fields = agentRuntime(agent, path, directory)
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

export function configuredAgentOpen(agent: AgentKind, preferences: AgentPreferences): ServerParams<'codex.open'> {
  return {
    agent, ...configuredAgentRuntime(agent, preferences),
    ...(agentSdkSelected(agent, preferences) ? { claudeSdk: true } : {}),
    ...(agent === 'codex' && preferences.promptSuggestions ? { codexPromptSuggestions: true } : {}),
    ...(agent === 'codex' && preferences.backgroundTasks !== false ? { codexBackgroundTasks: true } : {}),
  }
}
