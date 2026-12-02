// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { useSettings } from '../features/settings/settingsStore'
import { toModelOptions } from '../lib/models'
import { overridesFor, threadPrefsKey, useModels } from '../store/models'
import { ContextUsageDetails } from './ContextUsageDetails'
import { ContextRing, ModelPicker, formatTokensPrecise } from './ModelPicker'

const { session } = vi.hoisted(() => ({ session: { opened: true, rpc: { request: vi.fn() }, state: { threads: {} } } }))
vi.mock('../store/codex', () => ({
  useCodex: (selector: (state: { sessions: Record<string, typeof session> }) => unknown) =>
    selector({ sessions: { 'pi:local': session, 'codex:local': session, 'claude:local': session } }),
}))
vi.mock('../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('./primitives', () => ({
  PopoverRoot: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: ({ children }: { children: ReactNode }) => children,
  // 渲染悬浮卡内容，便于断言详情。
  Tip: ({ label, children }: { label: ReactNode; children: ReactNode }) => <>{children}<div data-tip>{label}</div></>,
}))
vi.mock('./ui', () => ({
  EmptyState: () => null,
  ErrorNote: () => null,
  IconButton: ({ label, children }: { label: string; children: ReactNode }) => <button aria-label={label}>{children}</button>,
  Spinner: () => null,
}))

it('无上下文窗口时仍显示 Claude 和 pi 的单轮统计', () => {
  const tokenUsage = { last: { totalTokens: 128 }, modelContextWindow: null, estimated: true, estimatedCostUsd: 0.012 }
  const html = renderToStaticMarkup(<ContextRing tokenUsage={tokenUsage} />)
  expect(html).toContain('查看最近一轮用量')
  expect(html).toContain('128 tokens')
  expect(html).not.toMatch(/费用|\$0\.012/)
  expect(html).not.toContain('上下文已用')
  expect(html).toContain('<svg')
  const host = document.createElement('div')
  host.innerHTML = html
  expect(host.querySelector('[role="img"]')?.textContent).toBe('')
})

it('有窗口时在圆环内显示占用数值，悬浮卡列出已用/窗口和进度条', () => {
  const tokenUsage = { last: { totalTokens: 126_700 }, modelContextWindow: 258_400 }
  const html = renderToStaticMarkup(<ContextRing tokenUsage={tokenUsage} onClick={() => undefined} />)
  expect(html).toContain('aria-label="上下文已用 49%"')
  expect(html).toContain('<svg width="22" height="22"')
  expect(html).toContain('tabular-nums">49</span>')
  expect(html).toContain('126.7k/258.4k')
  expect(html).toContain('aria-valuenow="49"')
})

it.each([0, 100])('上下文占用为 %i%% 时保留环心读数', (percent) => {
  const tokenUsage = { last: { totalTokens: percent }, modelContextWindow: 100 }
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<ContextRing tokenUsage={tokenUsage} onClick={() => undefined} />)
  const button = host.querySelector('button')
  expect(button?.textContent).toBe(String(percent))
  expect(button?.getAttribute('aria-label')).toBe(`上下文已用 ${percent}%`)
})

it('会话暂无用量时仍显示圆环，草稿无用量时不显示', () => {
  expect(renderToStaticMarkup(<ContextRing tokenUsage={undefined} onClick={() => undefined} />)).toContain('暂无对话用量')
  expect(renderToStaticMarkup(<ContextRing tokenUsage={undefined} />)).toBe('')
})

it('会话用量详情以两位小数显示窗口读数，并展示工具调用次数', () => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<ContextUsageDetails agent="claude" thread={{
    id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [],
    tokenUsage: { last: { inputTokens: 36_966, totalTokens: 36_966 }, modelContextWindow: 933_888 },
    items: [{ kind: 'command', id: 'command', command: 'pwd', output: '', status: 'completed' }],
    turns: [{ id: 'turn', itemIds: ['command'], startedAtMs: null, durationMs: null }],
  }} />)
  expect([...host.querySelectorAll('[aria-label="Tokens"] dd')].map((item) => item.textContent))
    .toEqual(['36.97 k', '896.92 k', '933.89 k'])
  expect(host.querySelector('[aria-label="最近一轮工具调用"]')?.textContent).toContain('命令执行1')
  expect(host.textContent).toContain('最近上报明细')
  expect(host.textContent).not.toContain('使用建议')
})

it('详情数字保留一位小数', () => {
  expect(formatTokensPrecise(950)).toBe('950')
  expect(formatTokensPrecise(12_000)).toBe('12k')
  expect(formatTokensPrecise(126_749)).toBe('126.7k')
  expect(formatTokensPrecise(1_250_000)).toBe('1.3M')
})

it('pi 草稿自动显示模型，会话启动后立即重取模型', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  session.rpc.request
    .mockResolvedValueOnce({ data: [{ model: 'provider/model', displayName: '启动时的模型' }] })
    .mockResolvedValueOnce({ data: [{ model: 'provider/model', displayName: '测试模型' }] })
  try {
    await act(() => root.render(
      <ModelPicker targetId="local" agent="pi" threadId={null} />,
    ))
    expect(host.querySelector('[aria-label="选择模型与推理强度"]')?.textContent).toContain('启动时的模型')

    await act(() => root.render(<ModelPicker targetId="local" agent="pi" threadId="first" />))
    expect(session.rpc.request).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[aria-label="选择模型与推理强度"]')?.textContent).toContain('测试模型')
  } finally {
    await act(() => root.unmount())
    useModels.setState(original)
    vi.unstubAllGlobals()
  }
})

it('Claude 首次展开时过滤仍选中的隐藏模型，刷新后再次打开列表一致', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalModels = useModels.getState()
  const originalSettings = useSettings.getState().settings
  const host = document.createElement('div')
  const root = createRoot(host)
  const data = [
    { model: 'opus', displayName: 'Opus 5.5', isDefault: true },
    { model: 'sonnet', displayName: 'Sonnet 5.5' },
    { model: 'haiku', displayName: 'Haiku 5.5' },
    { model: 'claude-sonnet-5', displayName: 'Sonnet 5' },
  ]
  let finishRefresh!: (result: { data: typeof data }) => void
  session.rpc.request.mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve }))
  const key = threadPrefsKey('local', 'claude', 'thread')
  useModels.setState({ lists: { 'claude:local': {
    models: toModelOptions(data, 'claude'), loading: false, error: null,
  } }, threadPrefs: { [key]: { model: 'claude-sonnet-5', effort: 'medium', serviceTier: null } } })
  useSettings.setState({ settings: {
    ...originalSettings, general: { ...originalSettings.general, hiddenModels: { claude: ['claude-sonnet-5'] } },
  } })
  const render = (open: boolean) => root.render(<ModelPicker targetId="local" agent="claude" threadId="thread" open={open} />)
  const options = () => [...host.querySelectorAll('[role="option"]')].map((row) => row.textContent)
  try {
    await act(() => render(true))
    expect(host.querySelector('[aria-label="选择模型与推理强度"] .truncate')?.textContent).toBe('Sonnet 5')
    expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'])
    expect(overridesFor('local', 'claude', 'thread').model).toBe('claude-sonnet-5')

    await act(() => render(false))
    await act(() => finishRefresh({ data: data.slice(0, 3) }))
    await act(() => render(true))
    expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'])
    expect(host.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe('Opus 5.5')
  } finally {
    finishRefresh({ data })
    await act(() => root.unmount())
    useModels.setState(originalModels)
    useSettings.setState({ settings: originalSettings })
    vi.unstubAllGlobals()
  }
})

it('模型按钮区分三种速度，发送时保留所选档位 ID', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  session.rpc.request.mockResolvedValueOnce({ data: [{
    model: 'sol', serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultra Fast' }],
  }] })
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="codex" threadId={null} open />))
    const trigger = host.querySelector('[aria-label="选择模型与推理强度"]')!
    const speeds = Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="速度"] button'))
    expect(speeds.map((button) => button.textContent)).toEqual(['标准', '快速', '超快'])
    await act(() => speeds[1]!.click())
    expect(trigger.querySelectorAll('.lucide-zap')).toHaveLength(1)
    expect(overridesFor('local', 'codex').serviceTier).toBe('priority')
    await act(() => speeds[2]!.click())
    expect(speeds[2]!.getAttribute('aria-checked')).toBe('true')
    expect(trigger.querySelectorAll('.lucide-zap')).toHaveLength(0)
    expect(trigger.querySelectorAll('svg.qn-ultrafast-icon')).toHaveLength(1)
    expect(trigger.getAttribute('aria-description')).toBe('超快')
    expect(overridesFor('local', 'codex').serviceTier).toBe('ultrafast')
    await act(() => speeds[0]!.click())
    expect(trigger.querySelectorAll('.lucide-zap, .qn-ultrafast-icon')).toHaveLength(0)
    expect(overridesFor('local', 'codex').serviceTier).toBeNull()
  } finally {
    await act(() => root.unmount())
    useModels.setState(original)
    vi.unstubAllGlobals()
  }
})
