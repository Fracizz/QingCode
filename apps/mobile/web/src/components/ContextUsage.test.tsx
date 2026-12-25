// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ContextUsage } from './ContextUsage'

it('无用量数据也能打开压缩入口，点压缩会话直接发送请求并关闭面板', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onCompact = vi.fn()
  const button = (name: string) => [...host.querySelectorAll('button')].find((item) =>
    item.textContent?.trim() === name || item.getAttribute('aria-label') === name)
  const click = async (name: string) => {
    const target = button(name)
    expect(target).toBeDefined()
    await act(() => target?.click())
  }

  try {
    await act(() => root.render(<ContextUsage agent="codex" tokenUsage={null} compact={{ busy: false, blockedReason: null, onCompact }} />))
    await click('查看上下文，暂无上下文用量')
    expect(onCompact).not.toHaveBeenCalled()
    expect(host.querySelector('dialog')?.textContent).toContain('尚无用量数据')
    await click('压缩对话')
    expect(onCompact).toHaveBeenCalledTimes(1)
    expect(host.querySelector('dialog')).toBeNull()

    await act(() => root.render(<ContextUsage agent="codex" tokenUsage={null}
      compact={{ busy: false, blockedReason: null, willQueue: true, onCompact }} />))
    await click('查看上下文，暂无上下文用量')
    await click('排队压缩')
    expect(onCompact).toHaveBeenCalledTimes(2)
    expect(host.querySelector('dialog')).toBeNull()

    const tokenUsage = { last: { totalTokens: 128 }, modelContextWindow: null, estimated: true, estimatedCostUsd: 0.012 }
    await act(() => root.render(<ContextUsage agent="claude" tokenUsage={tokenUsage} />))
    await click('查看对话用量')
    const usage = host.querySelector('[aria-label="对话用量"]')
    expect(usage?.textContent).toContain('0.13 K')
    expect(usage?.textContent).not.toMatch(/费用|0\.012/)
    expect(usage?.querySelector('progress')).toBeNull()
    // 没有窗口大小时显示空环，保留相同的环径。
    expect(host.querySelector('[data-testid="context-ring"] circle:nth-of-type(2)')?.getAttribute('stroke-dasharray')).toBe('0 100')
    expect(button('查看对话用量')?.textContent).toBe('')

    for (const [percent, color] of [[0, 'text-qn-muted'], [80, 'text-qn-warn'], [100, 'text-qn-danger']] as const) {
      const usageWithWindow = { last: { totalTokens: percent }, modelContextWindow: 100, estimated: percent === 100 }
      await act(() => root.render(<ContextUsage agent="codex" tokenUsage={usageWithWindow} />))
      const ring = host.querySelector('[data-testid="context-ring"]')
      expect(ring?.getAttribute('width')).toBe('22')
      expect(ring?.getAttribute('stroke-width')).toBe('2.5')
      expect(ring?.querySelectorAll('circle')[1]?.getAttribute('stroke-dasharray')).toBe(`${percent} 100`)
      expect(ring?.parentElement?.classList.contains(color)).toBe(true)
      expect(button(`查看上下文，上下文已用 ${percent}%`)?.textContent).toBe(String(percent))
    }

    await act(() => root.render(<ContextUsage agent="pi" compact={{ busy: false, blockedReason: null, onCompact }} tokenUsage={{
      last: { totalTokens: 8_000 }, total: { totalTokens: 1_250, inputTokens: 1_200, outputTokens: 50 },
      modelContextWindow: 10_000, estimated: true,
    }} thread={{ id: 'thread', status: 'running', activeTurnId: 'turn', pendingApprovals: [], compactInstructions: true,
      sessionUsage: { totalTokens: 2_500, inputTokens: 2_400, outputTokens: 100, estimatedCostUsd: 0.012 },
      items: [{ kind: 'other', type: 'dynamicToolCall', id: 'file', summary: 'read' }],
      turns: [{ id: 'turn', itemIds: ['file'], startedAtMs: null, durationMs: null }],
    }} />))
    const panel = host.querySelector('dialog')
    expect(panel?.querySelector('progress')?.value).toBe(80)
    expect([...panel!.querySelectorAll('[aria-label="Tokens"] dd')].map((item) => item.textContent))
      .toEqual(['8.00 K / 10.00 K', '2.00 K'])
    expect(panel?.textContent).toContain('最近一轮用量1.25 K')
    expect(panel?.textContent).toContain('对话累计用量2.50 K')
    // 概览以外的分组默认收进一行，手机不重复显示与最近用量相同的 Token 构成。
    const outer = [...panel!.querySelectorAll<HTMLDetailsElement>('.qn-ctx-sheet > details')]
    expect(outer.map(group => [group.getAttribute('aria-label'), group.open])).toEqual([['更多用量', false]])
    await act(() => outer[0]!.querySelector('summary')!.click())
    expect(outer[0]!.open).toBe(true)
    const groups = [...outer[0]!.querySelectorAll<HTMLDetailsElement>('.qn-ctx-more > details')]
    expect(groups.map(group => group.getAttribute('aria-label'))).toEqual([
      '最近一轮用量', '对话累计用量', '本轮工具调用',
    ])
    expect(groups.every(group => !group.open)).toBe(true)
    await act(() => groups[1]!.querySelector('summary')!.click())
    expect(groups.map(group => group.open)).toEqual([false, true, false])
    expect(groups.slice(0, 2).flatMap(group => [...group.querySelectorAll('dd')].map(item => item.textContent)))
      .toEqual(['1.20 K', '0.05 K', '2.40 K', '0.10 K'])
    expect(panel?.textContent).toContain('估算费用')
    expect(panel?.querySelector('[aria-label="本轮工具调用"]')?.textContent).toContain('read1')
    expect(panel?.textContent).not.toContain('使用建议')
    // 数据再长也只滚动数据区，压缩操作始终露在外面。
    expect(panel?.querySelector('.qn-ctx-sheet button, .qn-ctx-sheet textarea')).toBeNull()
    expect(panel?.querySelector('.qn-ctx-footer')?.textContent).toContain('压缩对话')
    const input = panel?.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, '保留测试结论')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('压缩对话')
    expect(onCompact).toHaveBeenLastCalledWith('保留测试结论')

    for (const agent of ['codex', 'claude', 'pi'] as const) {
      await act(() => root.render(<ContextUsage agent={agent} tokenUsage={null} panel="usage" thread={{
        id: agent, status: 'idle', activeTurnId: null, pendingApprovals: [],
        items: [
          { kind: 'command', id: 'cmd', command: 'pwd', status: 'interrupted', output: '' },
          { kind: 'other', type: 'webSearch', id: 'search', summary: '' },
        ],
        turns: [{ id: 'latest', itemIds: ['search'], startedAtMs: null, durationMs: null }],
      }} />))
      const latest = host.querySelector('details[aria-label="最近一轮工具调用"]')!
      const history = host.querySelector<HTMLDetailsElement>('details[aria-label="已加载记录中的工具调用"]')!
      expect(latest.textContent).toContain('内置工具1网页搜索1')
      expect(latest.textContent).not.toContain('命令执行')
      expect(history.querySelector('summary')?.textContent).toBe('已加载记录中的工具调用2 · 中断 1')
      expect(history.textContent).toContain('命令执行1')
      expect(host.querySelector('dialog')?.textContent).not.toMatch(/占用构成|记忆文件|估算/)
    }

    const windowUsage = {
      last: { totalTokens: 102_900, outputTokens: 240 }, modelContextWindow: 258_400,
      total: { totalTokens: 300, inputTokens: 60, outputTokens: 240 },
    }
    const showSpeed = (running: boolean, agent: 'codex' | 'claude' | 'pi' = 'claude', withWindow = false) =>
      act(() => root.render(<ContextUsage agent={agent} tokenUsage={withWindow ? windowUsage : null} thread={{
        id: 'speed', status: running ? 'running' : 'idle', activeTurnId: running ? 'a' : null, pendingApprovals: [], items: [],
        turns: [{ id: 'a', itemIds: [], startedAtMs: null, durationMs: null,
          tokenSpeed: { firstMs: 500, input: 200, cached: 100, output: 240, generationMs: 3000, liveRate: 43.3 } }],
      }} />))
    await showSpeed(true)
    expect(host.textContent).not.toContain('tok/s')
    await click('查看对话用量')
    expect(host.querySelector('dialog details[aria-label="实时输出"] summary')?.textContent).toBe('实时输出≈43.3 tok/s')
    await showSpeed(false)
    const speed = host.querySelector<HTMLDetailsElement>('details[aria-label="最近一轮平均输出"]')!
    expect(speed.open).toBe(false)
    expect(speed.querySelector('summary')?.textContent).toBe('最近一轮平均输出≈80.0 tok/s')
    await act(() => speed.querySelector('summary')!.click())
    expect(speed.open).toBe(true)
    expect(speed.textContent).toContain('缓存命中率50.0%')
    expect(speed.textContent).toContain('首请求输入吞吐量≈200.0 tok/s')
    expect(host.textContent).not.toContain('尚无用量数据')

    const heading = () => host.querySelector('.qn-ctx .qn-ctx-head')?.textContent
    for (const agent of ['codex', 'claude', 'pi'] as const) {
      await showSpeed(true, agent, true)
      expect(heading()).toMatch(/上下文占用.*实时输出.*≈43\.3 tok\/s.*40%/)
      expect(host.querySelector('.qn-ctx-sheet > details[aria-label="实时输出"]')).toBeNull()
      await showSpeed(false, agent, true)
      expect(heading()).toMatch(/最近一轮平均输出.*≈80\.0 tok\/s.*40%/)
      expect(host.textContent?.match(/≈80\.0 tok\/s/g)).toHaveLength(1)
      expect(host.querySelector('[aria-label="更多用量"] [aria-label="最近一轮平均输出"]')?.textContent).toContain('缓存命中率50.0%')
    }
    // 只有上下文读数时，不用已用 Token 数推算速度，也不沿用上个会话的读数。
    await act(() => root.render(<ContextUsage agent="claude" tokenUsage={windowUsage} />))
    expect(heading()).toContain('— tok/s')
    expect(heading()).not.toContain('≈')
    expect(host.querySelector('.qn-ctx-stats')?.textContent).toContain('102.90 K / 258.40 K')
  } finally {
    await act(() => root.unmount())
    host.remove()
    methods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
    vi.unstubAllGlobals()
  }
})

it('占用构成默认折叠，点标题展开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rpc = { request: vi.fn(async () => ({ available: true, window: 200_000, autoCompactThreshold: 150_000, categories: [
    { id: 'messages', name: 'Messages', kind: 'used', tokens: 80_000 },
  ] })) }
  try {
    await act(async () => root.render(<ContextUsage agent="claude" panel="usage" rpc={rpc as never} onPanelChange={() => {}}
      tokenUsage={{ last: { totalTokens: 80_000 }, modelContextWindow: 200_000 }}
      thread={{ id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [], items: [], turns: [] }} />))
    expect(host.querySelector('.qn-ctx')?.textContent).toContain('自动压缩阈值 150.00 K')
    expect(host.querySelector<HTMLElement>('progress + span')?.style.left).toBe('75%')
    const summary = [...host.querySelectorAll('summary')].find((item) => item.textContent?.startsWith('占用构成'))!
    const section = summary.parentElement as HTMLDetailsElement
    expect(section.open).toBe(false)
    expect(section.textContent).toContain('对话消息')
    await act(() => summary.click())
    expect(section.open).toBe(true)
  } finally {
    await act(() => root.unmount())
    host.remove()
    methods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
    vi.unstubAllGlobals()
  }
})
