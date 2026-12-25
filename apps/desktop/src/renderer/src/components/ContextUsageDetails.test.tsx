// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentKind, CodexRpcLike, ThreadView } from '@qn/codex-client'
import { ContextUsageDetails } from './ContextUsageDetails'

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
  let answer: unknown = { available: true, window: 10_000, categories: [
    { id: 'system_prompt', kind: 'used', tokens: 200 }, { id: 'messages', kind: 'used', tokens: 800 },
    { id: 'mcp_tools', kind: 'used', tokens: 100, details: [{ name: 'github', tokens: 100 }] },
  ] }
  const request = vi.fn(async () => answer)
  const render = (view: ThreadView, agent: AgentKind = 'claude') => act(() =>
    root.render(<ContextUsageDetails agent={agent} thread={view} rpc={{ request } as unknown as CodexRpcLike} />))
  const section = () => host.querySelector('[aria-label="占用构成"]')

  await render(thread('a'))
  expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/contextUsage/read', { threadId: 'a' })
  expect([...section()!.querySelectorAll('ul:first-of-type > li')].map((item) => item.textContent)).toEqual(
    ['对话消息0.80 k8.0%', '系统提示词0.20 k2.0%', 'MCP 工具0.10 k1.0%github0.10 k', 'github0.10 k'])

  await render(thread('a', 2000))
  expect(request).toHaveBeenCalledTimes(2)
  answer = { available: false }
  await render(thread('b'))
  expect(section()).toBeNull()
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
  expect(host.querySelector('[aria-label="最近上报用量构成"]')?.textContent).toContain('缓存读取0.60 k60%')
  expect(host.textContent).toContain('缓存命中率75.0%')
  expect(host.textContent).toContain('对话累计用量6,000 tokens')
  expect(host.textContent).toContain('缓存命中率60.0%')
  expect(host.textContent).not.toContain('估算费用')
})
