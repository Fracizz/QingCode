// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TargetUsageSummary } from './AccountUsageSummary'

it('有分类图时不重复画每日总量图，选择日历日期会同步更新分类堆叠明细', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const now = new Date(2026, 11, 2, 12).getTime()
  const report = { importedAt: now, daily: [
    { date: '2026-11-30', totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    { date: '2026-12-02', totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheReadTokens: 30, cacheCreationTokens: 0 },
  ] }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TargetUsageSummary report={report} now={now} />))
    expect(host.textContent).not.toContain('每日用量')
    expect(host.textContent).toContain('近 7 天明细')
    expect([...host.querySelectorAll('[aria-label="报表信息"] > div')].map((row) => row.textContent))
      .toEqual(['记录范围2026-11-30 – 2026-12-02', '导入时间2026/12/02 12:00'])
    const calendar = host.querySelector('figure[aria-label="用量日历"]')!
    const stack = host.querySelector('figure[aria-label="每日分类用量"]')!
    expect(calendar.querySelectorAll('button')).toHaveLength(7)
    expect(stack.querySelectorAll('button')).toHaveLength(7)
    expect(stack.querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label')).toContain('未缓存输入 50')
    const missing = calendar.querySelector<HTMLButtonElement>('button[aria-label="12/1 · 暂无记录"]')!
    await act(() => missing.click())
    expect(stack.querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label')).toBe('12/1 · 暂无记录')
    expect(calendar.querySelector('button[aria-label="11/30 · 0 tokens"] [data-level="zero"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
