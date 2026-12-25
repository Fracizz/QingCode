import { expect, it } from 'vitest'
import type { CodexRpcLike } from './api'
import { formatContextPercent, parseContextBreakdown, readContextBreakdown } from './contextBreakdown'

const reply = {
  available: true, window: 200_000,
  categories: [
    { id: 'system_prompt', name: 'System prompt', kind: 'used', tokens: 3000 },
    { id: 'messages', name: 'Messages', kind: 'used', tokens: 40_000 },
    { id: 'mcp_tools', name: 'MCP tools', kind: 'used', tokens: 5000, details: [{ name: 'github', tokens: 5000 }, { name: '', tokens: 1 }] },
    { id: 'future', name: 'Future category', kind: 'used', tokens: 10 },
    { id: 'mcp_tools_deferred', name: 'x', kind: 'deferred', tokens: 700 },
    { id: 'autocompact_buffer', name: 'x', kind: 'buffer', tokens: 33_000 },
    { id: 'free_space', name: 'x', kind: 'free', tokens: 100_000 },
  ],
}

it('已占用的分类从多到少排列，预留和按需加载另计，剩余空间不列出', () => {
  const breakdown = parseContextBreakdown(reply)!
  expect(breakdown.used.map(({ name, tokens, percent }) => [name, tokens, percent])).toEqual([
    ['对话消息', 40_000, 20], ['MCP 工具', 5000, 2.5], ['系统提示词', 3000, 1.5], ['Future category', 10, 0.005],
  ])
  expect(breakdown.used[1]!.details).toEqual([{ name: 'github', label: 'github', tokens: 5000 }])
  expect(breakdown).toMatchObject({ reserved: 33_000, deferred: 700 })
})

it('会话未运行、回包无效或旧目标不支持时返回空', async () => {
  for (const value of [null, { available: false }, { available: true }, { available: true, categories: [{ kind: 'free', tokens: 1 }] }]) {
    expect(parseContextBreakdown(value)).toBeNull()
  }
  const rpc = { request: async () => { throw new Error('-32601') } } as unknown as CodexRpcLike
  await expect(readContextBreakdown(rpc, 't')).resolves.toBeNull()
})

it('同名的记忆文件带上所在目录', () => {
  const details = [{ name: 'D:\\repo\\CLAUDE.md', tokens: 2 }, { name: '/home/me/.claude/CLAUDE.md', tokens: 1 }]
  const breakdown = parseContextBreakdown({ available: true, categories: [{ id: 'memory_files', kind: 'used', tokens: 3, details }] })
  expect(breakdown?.used[0]?.details.map(({ label }) => label)).toEqual(['repo/CLAUDE.md', '.claude/CLAUDE.md'])
})

it('占比很小时不显示成 0', () => {
  expect([0.005, 1.5, 20.4].map(formatContextPercent)).toEqual(['<0.1%', '1.5%', '20%'])
})

it('只有阈值时仍能读取，窗口未知时不显示分类百分比', () => {
  expect(parseContextBreakdown({ available: true, window: 200_000, categories: [], autoCompactThreshold: 160_000 }))
    .toMatchObject({ used: [], compactAt: { window: 200_000, tokens: 160_000 } })
  for (const autoCompactThreshold of [-1, 0, NaN, 1.5, '160000', 200_000, 300_000]) {
    expect(parseContextBreakdown({ ...reply, autoCompactThreshold })?.compactAt).toBeUndefined()
  }
  expect(parseContextBreakdown({ ...reply, window: null })?.used[0]?.percent).toBeNull()
})
