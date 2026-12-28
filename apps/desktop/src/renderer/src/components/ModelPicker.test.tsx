// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { contextSpeed } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { useSettings } from '../features/settings/settingsStore'
import { toModelOptions } from '../lib/models'
import { overridesFor, threadPrefsKey, useModels } from '../store/models'
import { ContextUsageDetails } from './ContextUsageDetails'
import { ContextRing, ModelPicker } from './ModelPicker'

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
  Modal: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => <div data-modal>{children}{footer}</div>,
  IconButton: ({ label, children }: { label: string; children: ReactNode }) => <button aria-label={label}>{children}</button>,
  Spinner: () => null,
}))

it('无上下文窗口时仍显示 Claude 和 pi 的单轮统计', () => {
  const tokenUsage = { last: { totalTokens: 128 }, modelContextWindow: null, estimated: true, estimatedCostUsd: 0.012 }
  const html = renderToStaticMarkup(<ContextRing tokenUsage={tokenUsage} />)
  expect(html).toContain('查看最近一轮用量')
  expect(html).toContain('0.13 K')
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
  expect(html).toContain('126.70 K / 258.40 K')
  expect(html).toContain('aria-valuenow="49"')
})

it('用量圆环悬浮卡只补充一行速度，不改变环心数字', () => {
  const speed = contextSpeed({ id: 't', status: 'idle', activeTurnId: null, items: [], pendingApprovals: [], turns: [{
    id: 'a', itemIds: [], startedAtMs: null, durationMs: null, tokenSpeed: { output: 130, generationMs: 3000 },
  }] })
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<ContextRing tokenUsage={{ last: { totalTokens: 32 }, modelContextWindow: 100 }}
    speed={speed} onClick={() => undefined} />)
  expect(host.querySelector('button')?.textContent).toBe('32')
  expect(host.querySelector('[data-tip]')?.textContent).toContain('最近一轮平均输出≈43 tok/s')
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

it('会话用量详情以一行显示已用与窗口，没有对话累计时列最近上报', () => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<ContextUsageDetails agent="claude" thread={{
    id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [],
    tokenUsage: { last: { totalTokens: 112_568, inputTokens: 112_565, cachedInputTokens: 111_297,
      cacheWriteInputTokens: 1_266, outputTokens: 3 }, modelContextWindow: 1_000_000 },
    items: [{ kind: 'command', id: 'command', command: 'pwd', output: '', status: 'completed' }],
    turns: [{ id: 'turn', itemIds: ['command'], startedAtMs: null, durationMs: null }],
  }} />)
  expect(host.querySelector('[aria-label="上下文占用"]')?.textContent).toBe('上下文占用112.57 K / 1.00 M11%')
  expect([...host.querySelectorAll('[aria-label="最近上报用量"] dd')].map((item) => item.textContent))
    .toEqual(['112.57 K', '111.30 K', '1.27 K', '<0.01 K'])
  expect(host.querySelector('[aria-label="工具调用"]')?.textContent).toContain('命令执行1')
  expect(host.textContent).not.toContain('使用建议')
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

it('pi 的同名候选模型显示提供方，并按完整 ID 选择', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const standard = 'opencode/deepseek-v4.1-flash'
  const go = 'opencode-go/deepseek-v4.1-flash'
  session.rpc.request.mockResolvedValueOnce({ data: [
    { model: standard, displayName: 'DeepSeek V4.1 Flash', isDefault: true },
    { model: go, displayName: 'DeepSeek V4.1 Flash' },
  ] })
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="pi" threadId="pi-thread" open />))
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options.map((option) => option.textContent)).toEqual([
      'opencode / DeepSeek V4.1 Flash', 'opencode-go / DeepSeek V4.1 Flash',
    ])
    await act(() => options[1]?.click())
    expect(overridesFor('local', 'pi', 'pi-thread').model).toBe(go)
  } finally {
    await act(() => root.unmount())
    useModels.setState(original)
    vi.unstubAllGlobals()
  }
})

it('Claude 模型按钮从首次渲染就隐藏模型名，候选和搜索也遵循隐藏设置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalModels = useModels.getState()
  const originalSettings = useSettings.getState().settings
  const host = document.createElement('div')
  const root = createRoot(host)
  const data = [
    { model: 'opus', displayName: 'Opus 5.5', isDefault: true },
    { model: 'sonnet', displayName: 'Sonnet 5.5' },
    { model: 'haiku', displayName: 'Haiku 5.5' },
    { model: 'claude-opus-5', displayName: 'Opus 5' },
  ]
  let finishRefresh!: (result: { data: typeof data }) => void
  session.rpc.request.mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve }))
  const key = threadPrefsKey('local', 'claude', 'thread')
  useModels.setState({ lists: { 'claude:local': {
    models: toModelOptions(data, 'claude'), loading: false, error: null,
  } }, threadPrefs: { [key]: { model: 'claude-opus-5', effort: 'medium', serviceTier: null } } })
  useSettings.setState({ settings: {
    ...originalSettings, general: { ...originalSettings.general, hiddenModels: { claude: ['claude-opus-5'] } },
  } })
  const render = (open: boolean) => root.render(<ModelPicker targetId="local" agent="claude" threadId="thread" open={open} />)
  const options = () => [...host.querySelectorAll('[role="option"]')].map((row) => row.textContent)
  try {
    await act(() => render(false))
    const trigger = host.querySelector('[aria-label="选择模型与推理强度"]')!
    expect(trigger.textContent).toBe('Opus 5中')
    expect(trigger.querySelector('.qn-composer-effort')?.textContent).toBe('中')
    expect(trigger.getAttribute('data-qn-tip')).toBe('Opus 5 · 中')

    await act(() => render(true))
    expect(trigger.textContent).toBe('Opus 5中')
    expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'])
    expect(overridesFor('local', 'claude', 'thread').model).toBe('claude-opus-5')

    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(() => {
      setValue.call(input, 'claude-opus-5')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(input.value).toBe('claude-opus-5')
    expect(options()).toEqual([])

    await act(() => {
      setValue.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(() => render(false))
    await act(() => finishRefresh({ data: data.slice(0, 3) }))
    expect(trigger.getAttribute('data-qn-tip')).toBe('Opus 5.5 · 中')
    await act(() => render(true))
    expect(trigger.querySelector('.truncate')?.textContent).toBe('Opus 5.5')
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

it('模型列表加载失败后不打开选择器也会自动重拉一次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  useModels.setState({ lists: {} })
  session.rpc.request.mockReset()
  session.rpc.request.mockRejectedValueOnce(new Error('连接中断'))
  session.rpc.request.mockResolvedValueOnce({ data: [{ model: 'opus', displayName: 'Opus 5.5', isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }] })
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="claude" threadId="thread" />))
    const trigger = () => host.querySelector('[aria-label="选择模型与推理强度"]')!
    expect(session.rpc.request).toHaveBeenCalledTimes(1)
    expect(trigger().textContent).toBe('模型')
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(session.rpc.request).toHaveBeenCalledTimes(2)
    expect(trigger().querySelector('.truncate')?.textContent).toBe('Opus 5.5')
  } finally {
    await act(() => root.unmount())
    session.rpc.request.mockReset()
    useModels.setState(original)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('七档推理强度悬停显示英文档位和说明，选中「持续」后发送原始 persistent ID', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  session.rpc.request.mockResolvedValueOnce({ data: [{
    model: 'astra', defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
      .map((reasoningEffort) => ({ reasoningEffort })),
  }] })
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="codex" threadId={null} open />))
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="推理强度"] button'))
    expect(buttons.map((button) => button.textContent)).toEqual(['低', '中', '高', '超高', '极高', '极致', '持续'])
    const tips = Array.from(host.querySelectorAll('[aria-label="推理强度"] [data-tip]'), (tip) => tip.textContent)
    expect(tips.map((tip) => tip?.split(' · ')[0])).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
    expect(tips[6]).toBe('persistent · 持续处理耗时较长的任务')
    await act(() => buttons[6]!.click())
    expect(buttons[6]!.getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[aria-label="选择模型与推理强度"] .qn-composer-effort')?.textContent).toBe('持续')
    expect(overridesFor('local', 'codex').effort).toBe('persistent')
  } finally {
    await act(() => root.unmount())
    useModels.setState(original)
    vi.unstubAllGlobals()
  }
})

it('Claude 开启快速模式前确认费用，取消时不改选择', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useModels.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  session.rpc.request.mockResolvedValueOnce({ data: [{ model: 'opus', isDefault: true, serviceTiers: [{ id: 'fast', name: 'Fast' }] }] })
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="claude" threadId={null} open />))
    const click = (text: string) => act(() => Array.from(host.querySelectorAll('button')).find((item) => item.textContent === text)!.click())
    await click('快速')
    expect(host.querySelector('[data-modal]')?.textContent).toContain('可能额外计费')
    await click('取消')
    expect(overridesFor('local', 'claude').serviceTier).toBeNull()
    await click('快速')
    await click('确认切换')
    expect(host.querySelector('[data-modal]')).toBeNull()
    expect(overridesFor('local', 'claude').serviceTier).toBe('fast')
    await click('标准')
    expect(overridesFor('local', 'claude').serviceTier).toBeNull()
  } finally {
    await act(() => root.unmount())
    useModels.setState(original)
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

it.each(['codex', 'claude', 'pi'] as const)('%s 的悬浮卡只展示最近用量中已有的输入、缓存和输出', (agent) => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<ContextRing agent={agent} tokenUsage={{
    modelContextWindow: 100_000,
    last: { totalTokens: 40_000, inputTokens: 39_000, cachedInputTokens: 20_000, outputTokens: 1000 },
    total: { totalTokens: 5000, inputTokens: 4000, outputTokens: 1000 },
  }} />)
  expect(host.querySelector('[data-tip] dl')?.textContent).toBe(agent === 'pi'
    ? '输入4.00 K输出1.00 K' : '输入39.00 K其中缓存命中20.00 K输出1.00 K')
})
