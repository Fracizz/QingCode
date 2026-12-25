// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentKind, CodexRpcLike, ThreadView } from '@qn/codex-client'
import { ContextUsageDetails, ContextUsagePopover } from './ContextUsageDetails'
import { TooltipProvider } from './primitives'

const thread = (id: string, totalTokens = 1000): ThreadView =>
  ({ id, status: 'idle', activeTurnId: null, items: [], pendingApprovals: [], tokenUsage: { last: { totalTokens }, modelContextWindow: 10_000 } })
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('Claude 对话显示占用构成，用量更新后重读，换对话时不沿用上一个对话的结果', async () => {
  let answer: unknown = { available: true, window: 10_000, autoCompactThreshold: 8000, categories: [
    { id: 'system_prompt', kind: 'used', tokens: 200 }, { id: 'messages', kind: 'used', tokens: 800 },
    { id: 'mcp_tools', kind: 'used', tokens: 100, details: [{ name: 'github', tokens: 100 }] },
  ] }
  const request = vi.fn(async () => answer)
  const render = (view: ThreadView, agent: AgentKind = 'claude') => act(() =>
    root.render(<ContextUsageDetails agent={agent} thread={view} rpc={{ request } as unknown as CodexRpcLike} />))
  const section = () => host.querySelector('[aria-label="占用构成"]')

  await render(thread('a'))
  expect(host.textContent).toContain('自动压缩阈值 8.00 K')
  expect(host.querySelector<HTMLElement>('[role="progressbar"] span')?.style.left).toBe('80%')
  expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/contextUsage/read', { threadId: 'a' })
  expect([...section()!.querySelectorAll('ul:first-of-type > li')].map((item) => item.textContent)).toEqual(
    ['对话消息0.80 K8.0%', '系统提示词0.20 K2.0%', 'MCP 工具0.10 K1.0%github0.10 K', 'github0.10 K'])

  await render(thread('a', 2000))
  expect(request).toHaveBeenCalledTimes(2)
  answer = { available: false }
  await render(thread('b'))
  expect(section()).toBeNull()
  expect(host.textContent).not.toContain('自动压缩阈值')
  expect(host.querySelector('[aria-label="上下文占用"]')).not.toBeNull()

  await render(thread('c'), 'codex')
  expect(request).toHaveBeenCalledTimes(3)
})

it('Codex 的最近用量构成、命中率和对话累计用量在同一面板展示', async () => {
  const view = { ...thread('c'), tokenUsage: {
    modelContextWindow: 10000,
    last: { totalTokens: 1000, inputTokens: 800, cachedInputTokens: 600, outputTokens: 200 },
    total: { totalTokens: 6000, inputTokens: 5000, cachedInputTokens: 3000, outputTokens: 1000 },
  } }
  await act(() => root.render(<ContextUsageDetails agent="codex" thread={view} />))
  expect(host.querySelector('[aria-label="最近上报用量构成"]')?.textContent).toContain('缓存读取0.60 K60%')
  expect(host.textContent).toContain('缓存命中率75.0%')
  expect(host.textContent).toContain('对话累计用量6.00 K')
  expect(host.textContent).toContain('缓存命中率60.0%')
  expect(host.textContent).not.toContain('估算费用')
  const groups = [...host.querySelectorAll<HTMLDetailsElement>('section > details')]
  expect(groups.map(group => group.querySelector('summary')?.textContent)).toEqual(['最近上报明细1.00 K', '对话累计用量6.00 K'])
  expect(groups.every(group => !group.open)).toBe(true)
})

it('输入框只在运行时显示速度，结束后在用量面板展开查看最近一轮', async () => {
  const view: ThreadView = { ...thread('s'), turns: [{
    id: 'a', startedAtMs: null, durationMs: null, itemIds: [],
    tokenSpeed: { liveRate: 43.3, firstMs: 500, output: 240, generationMs: 3000, input: 300, cached: 100 },
  }] }
  const render = (source: ThreadView) => act(() => root.render(<TooltipProvider>
    <ContextUsagePopover agent="pi" thread={source} />
  </TooltipProvider>))
  await render({ ...view, status: 'running', activeTurnId: 'a' })
  expect(host.querySelector('[data-qn-tip="实时输出"]')?.textContent).toBe('≈43.3 tok/s')
  await render(view)
  expect(host.textContent).not.toContain('tok/s')
  await act(() => root.render(<ContextUsageDetails agent="pi" thread={view} />))
  const group = host.querySelector('details')!
  expect(group.open).toBe(false)
  expect(group.querySelector('summary')?.textContent).toBe('最近一轮平均输出≈80.0 tok/s')
  await act(() => group.querySelector('summary')!.click())
  expect(group.open).toBe(true)
  expect(group.textContent).toContain('首请求输入吞吐量≈400.0 tok/s')
  expect(group.textContent).not.toContain('平均输出速度')
})

it.each(['codex', 'claude', 'pi'] as const)('%s 在没有 Token 读数时仍可查看已加载记录的分类次数', async (agent) => {
  const view: ThreadView = {
    ...thread(agent), tokenUsage: undefined,
    items: [
      { kind: 'command', id: 'cmd', command: 'pwd', status: 'failed', output: '' },
      { kind: 'other', type: 'mcpToolCall', id: 'tool', summary: 'search', toolDetails: { name: 'catalog · search', result: '' } },
      { kind: 'agent', id: 'reply', text: 'done', streaming: false },
    ],
    turns: [{ id: 'latest', itemIds: ['reply'], startedAtMs: null, durationMs: null }],
  }
  await act(() => root.render(<ContextUsageDetails agent={agent} thread={view} />))
  const group = host.querySelector<HTMLDetailsElement>('[aria-label="已加载记录中的工具调用"] details')!
  expect(group.querySelector('summary')?.textContent).toBe('已加载记录中的工具调用2 · 失败 1')
  await act(() => group.querySelector('summary')!.click())
  expect(group.open).toBe(true)
  expect(group.textContent).toContain('命令执行1')
  expect(group.textContent).toContain('MCP 工具1catalog · search1')
  expect(host.textContent).not.toMatch(/最近一轮工具调用|尚无用量数据|占用构成|记忆文件|估算/)
})
