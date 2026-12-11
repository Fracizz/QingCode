/**
 * Claude Code 内置、只在终端本地执行的斜杠命令（不发给模型）。会话里只有这类命令时，
 * SDK 的会话列表会把命令本身（如 `/clear`）当作标题，这里据此改为无标题，由客户端显示默认名称。
 * 自定义命令与技能（如 `/review PR 12`）是真实输入，不在此列。
 */
const LOCAL_SLASH_COMMANDS = new Set([
  'add-dir', 'agents', 'allowed-tools', 'bashes', 'bug', 'clear', 'compact', 'config', 'context', 'continue', 'cost',
  'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'keybindings', 'login', 'logout',
  'mcp', 'memory', 'model', 'output-style', 'permissions', 'plugin', 'plugins', 'privacy-settings', 'quit',
  'release-notes', 'rename', 'reset', 'resume', 'rewind', 'sandbox', 'settings', 'status', 'statusline', 'stickers',
  'tasks', 'terminal-setup', 'theme', 'todos', 'upgrade', 'usage', 'vim',
])

/** 文本是否只是一条本地斜杠命令（可带参数），如 `/clear`、`/model sonnet`。 */
export function isLocalSlashCommand(text: string): boolean {
  const name = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text.trim())?.[1]
  return name !== undefined && LOCAL_SLASH_COMMANDS.has(name.toLowerCase())
}
