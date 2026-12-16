import { emptySnapshot, type ClaudeRateLimitSnapshot } from './rateLimits'
import { claudePrompt } from './terminalChat'

/** 只读取 Claude 当前输入框下面明确标出的已用百分比。状态栏重置时间的时区由脚本决定。 */
export function terminalClaudeQuota(lines: string[]): ClaudeRateLimitSnapshot | undefined {
  if (claudePrompt(lines) === null) return
  const bottom = lines.findLastIndex((line) => /^\s*─{8,}\s*$/u.test(line))
  if (bottom < 0) return
  const footer = lines.slice(bottom + 1).join('\n')
  const matches = [...footer.matchAll(
    /(?:^|[\s|·])(5h|7d):\s*(\d{1,3}(?:\.\d+)?)\s*%(?=(?:[ \t]+(?:\d{1,2}-\d{1,2}[ \t]+)?\d{1,2}:\d{2})?[ \t]*(?:$|[|·]|\b(?:5h|7d|spend):))/gmu,
  )]
  const quotaWindow = (label: '5h' | '7d', windowDurationMins: number) => {
    const readings = matches.filter((match) => match[1] === label)
    const usedPercent = Number(readings[0]?.[2])
    return readings.length === 1 && usedPercent <= 100 ? { usedPercent, windowDurationMins, resetsAt: null } : null
  }
  const primary = quotaWindow('5h', 300)
  const secondary = quotaWindow('7d', 10_080)
  if (primary || secondary) return { ...emptySnapshot(), limitId: 'claude-statusline', primary, secondary }
}
