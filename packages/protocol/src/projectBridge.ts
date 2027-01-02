export const PROJECT_BRIDGE = {
  open: 'projects.bridge.open',
  installSkill: 'projects.bridge.installSkill',
  call: 'projects.bridge.call',
  reply: 'projects.bridge.reply',
  directory: 'projects.bridge.directory',
  event: 'projects.bridge.request',
} as const

export const PROJECT_BRIDGE_TIMEOUT_MS = 25_000
export const PROJECT_TOOL_GUIDE_START = '<qingcode-project-tool>'
export const PROJECT_TOOL_GUIDE_END = '</qingcode-project-tool>'

export function withoutProjectToolGuide(text: string): string {
  return text.replace(/(?:^|\n)<qingcode-project-tool>\n[\s\S]*?\n<\/qingcode-project-tool>(?=\n|$)/g, '')
}

export const AGENT_TOOL_GUIDE_START = '<qingcode-agent-tool>'
export const AGENT_TOOL_GUIDE_END = '</qingcode-agent-tool>'

/** Appended to user input when the chat may start other chats (T84), and by the archived delegation feature (T55). */
export function withoutAgentToolGuide(text: string): string {
  return text.replace(/(?:^|\n)<qingcode-agent-tool>\n[\s\S]*?\n<\/qingcode-agent-tool>(?=\n|$)/g, '')
}

export type ProjectBridgeAction =
  | { operation: 'list' }
  | { operation: 'add'; path: string; name?: string }
  | { operation: 'remove'; id: string }

export function parseProjectBridgeAction(value: unknown): ProjectBridgeAction | undefined {
  if (!value || typeof value !== 'object') return
  const { operation, path, name, id } = value as Record<string, unknown>
  if (operation === 'list') return { operation }
  if (operation === 'add' && typeof path === 'string' && path.length > 0 && path.length <= 4096 &&
      (name === undefined || (typeof name === 'string' && name.trim() !== '' && name.length <= 256))) {
    return { operation, path, ...(name === undefined ? {} : { name }) }
  }
  if (operation === 'remove' && typeof id === 'string' && id.length > 0 && id.length <= 128) return { operation, id }
}
