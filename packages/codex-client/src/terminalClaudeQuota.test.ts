import { describe, expect, it } from 'vitest'
import { remainingWindowParts } from './rateLimits'
import { terminalClaudeQuota } from './terminalClaudeQuota'

const rule = '─'.repeat(60)
const input = [rule, '❯ ', rule]
const footer = 'git:test | Sonnet 5.5 high | ctx:7% 68.7k/1M | 5h:12% 02:30 | 7d:73% 12-14 21:00'

describe('Claude 终端状态栏额度', () => {
  it('只读 5h 和 7d 已用比例，复用额度组件的剩余比例', () => {
    const snapshot = terminalClaudeQuota(['上一轮回复', ...input, footer, '⏵⏵ auto mode on (shift+tab to cycle)'])
    expect(snapshot).toMatchObject({
      limitId: 'claude-statusline',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 73, windowDurationMins: 10_080, resetsAt: null },
    })
    expect(remainingWindowParts(snapshot).map(({ remaining }) => remaining)).toEqual([88, 27])
  })

  it('接受官方示例格式、折行和只提供一个窗口', () => {
    expect(terminalClaudeQuota([...input, '[Sonnet] | 5h: 12% 7d: 73%'])?.secondary?.usedPercent).toBe(73)
    expect(terminalClaudeQuota([...input, 'Sonnet | 7d:', ' 73%'])?.secondary?.usedPercent).toBe(73)
    expect(terminalClaudeQuota([...input, 'Sonnet | 5h: 0%'])).toMatchObject({ primary: { usedPercent: 0 }, secondary: null })
  })

  it.each([
    [footer, ...input],
    [footer],
    [...input, 'ctx:7% 68.7k/1M'],
    [...input, '5h:123% | 7d:-1%'],
    [...input, '5h:88% remaining | 7d:27% left'],
    [...input, '5h:12% | 5h:17%'],
    [...input, footer, '❯ 1. Yes', 'Enter to confirm'],
  ])('忽略非当前状态栏或含义不明确的百分比', (...lines) => {
    expect(terminalClaudeQuota(lines)).toBeUndefined()
  })
})
