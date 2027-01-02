import { describe, expect, it, vi } from 'vitest'
import { agentRunUsage, contextBreakdown, updateBackgroundTasks } from './controls'

describe('上下文占用分类', () => {
  it('保留分类和数量，同一 MCP 服务的工具合计，未载入的工具不计', () => {
    expect(contextBreakdown({
      rawMaxTokens: 200_000, maxTokens: 160_000,
      categories: [
        { id: 'messages', name: 'Messages', tokens: 40_000, color: 'x', kind: 'used' },
        { id: 'mcp_tools', name: 'MCP tools', tokens: 5000, color: 'x', kind: 'used' },
        { id: 'free_space', name: 'Free space', tokens: 0, color: 'x', kind: 'free' },
      ],
      mcpTools: [
        { name: 'a', serverName: 'github', tokens: 2000 }, { name: 'b', serverName: 'github', tokens: 1000, isLoaded: true },
        { name: 'c', serverName: 'figma', tokens: 2000 }, { name: 'd', serverName: 'slack', tokens: 9000, isLoaded: false },
      ],
      memoryFiles: [{ path: '/repo/CLAUDE.md', type: 'Project', tokens: 900 }],
    })).toEqual({
      window: 200_000,
      categories: [
        { id: 'messages', name: 'Messages', kind: 'used', tokens: 40_000 },
        { id: 'mcp_tools', name: 'MCP tools', kind: 'used', tokens: 5000,
          details: [{ name: 'github', tokens: 3000 }, { name: 'figma', tokens: 2000 }] },
      ],
    })
  })

  it('没有分类数据时返回空', () => {
    for (const raw of [null, {}, { categories: [] }, { categories: [null, { name: 'x' }] }]) expect(contextBreakdown(raw)).toBeNull()
  })
})

it('子代理用量兼容工具结果和任务通知两种字段', () => {
  expect(agentRunUsage({ totalTokens: 12, totalToolUseCount: 3, totalDurationMs: 400 })).toEqual({ tokens: 12, toolCalls: 3, durationMs: 400 })
  expect(agentRunUsage({ total_tokens: 12, tool_uses: 0, duration_ms: 400 })).toEqual({ tokens: 12, toolCalls: 0, durationMs: 400 })
  for (const raw of [undefined, {}, { totalTokens: 'x' }]) expect(agentRunUsage(raw)).toBeUndefined()
})

it('后台任务进度带上 token 和用时，只有用时变化时不重复通知', () => {
  const progress = (usage: object) => ({ type: 'system', subtype: 'task_progress', task_id: 't', last_tool_name: 'Bash', usage })
  const [task] = updateBackgroundTasks(progress({ total_tokens: 500, tool_uses: 2, duration_ms: 1000 }), [{ id: 't', type: 'local_agent', description: '' }])!
  expect(task!.progress).toEqual({ lastTool: 'Bash', toolCalls: 2, tokens: 500, durationMs: 1000 })
  expect(updateBackgroundTasks(progress({ total_tokens: 500, tool_uses: 2, duration_ms: 9000 }), [task!])).toBeNull()
  expect(updateBackgroundTasks(progress({ total_tokens: 900, tool_uses: 2, duration_ms: 9000 }), [task!])![0]!.progress).toMatchObject({ tokens: 900, durationMs: 9000 })
})

it('自动压缩阈值必须来自已启用的 SDK 配置且位于完整窗口内', () => {
  const usage = { rawMaxTokens: 200_000, maxTokens: 120_000, autoCompactThreshold: 160_000, isAutoCompactEnabled: true }
  expect(contextBreakdown(usage)).toEqual({ window: 200_000, autoCompactThreshold: 160_000, categories: [] })
  for (const values of [{ isAutoCompactEnabled: false }, { isAutoCompactEnabled: undefined }, { autoCompactThreshold: 0 },
    { autoCompactThreshold: 200_000 }, { autoCompactThreshold: 1.5 }, { autoCompactThreshold: undefined }]) {
    expect(contextBreakdown({ ...usage, ...values, categories: [{ kind: 'buffer', tokens: 100 }] }))
      .not.toHaveProperty('autoCompactThreshold')
  }
})

it('后台任务快照沿用同一次运行的开始时间，新的运行重新计时', () => {
  vi.useFakeTimers({ now: 1000 })
  try {
    const snapshot = (run_id: string) => ({ type: 'system', subtype: 'background_tasks_changed',
      tasks: [{ task_id: 't', run_id, task_type: 'local_bash', description: '' }] })
    const first = updateBackgroundTasks(snapshot('a'), [])!
    vi.setSystemTime(5000)
    expect(updateBackgroundTasks(snapshot('a'), first)![0]!.startedAt).toBe(1000)
    expect(updateBackgroundTasks(snapshot('b'), first)![0]!.startedAt).toBe(5000)
  } finally {
    vi.useRealTimers()
  }
})
