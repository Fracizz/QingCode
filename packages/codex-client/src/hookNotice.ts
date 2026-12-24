export interface HookNotice {
  /** 触发的 Hook 事件，如 UserPromptSubmit、PreToolUse:Bash；多个去重后用顿号连接。 */
  event: string
  /** 折叠时显示的首行。 */
  summary: string
  /** 去掉每行重复前缀后的全文。 */
  body: string
}

const HOOK_PREFIX = /^((?:SessionStart|SessionEnd|Setup|UserPrompt[A-Za-z]+|PreToolUse|PostToolUse[A-Za-z]*|Permission[A-Za-z]+|Notification|Stop|StopFailure|Subagent(?:Start|Stop)|PreCompact|PostCompact)(?::\S+)?) says: ?/

/** Claude Hook 的 systemMessage 由 CLI 逐条加上「事件 says: 」。整段都来自 Hook 时才识别，其他提示返回 null。 */
export function parseHookNotice(text: string): HookNotice | null {
  if (!HOOK_PREFIX.test(text)) return null
  const events = new Set<string>()
  const body = text.split('\n').map((line) => {
    const match = HOOK_PREFIX.exec(line)
    if (!match) return line
    events.add(match[1]!)
    return line.slice(match[0].length)
  }).join('\n').trim()
  if (!body) return null
  return { event: [...events].join('、'), summary: body.split('\n', 1)[0]!.trim(), body }
}
