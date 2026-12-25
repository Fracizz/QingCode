// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { DirectTarget, SshTarget } from '../../../../shared/backendApi'
import { useTargets } from '../../store/targets'
import { ForceUpdateDialog } from '../ForceUpdateDialog'
import { SharedTooltip } from '../SharedTooltip'
import { TooltipProvider } from '../primitives'
import { ProjectHostPicker, TargetSectionHeader } from './TargetSwitcher'

vi.mock('../../lib/cn', () => ({ cn: (...classes: string[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../primitives', async (importOriginal) => {
  const childrenOnly = ({ children }: { children: ReactNode }) => children
  return {
    ...await importOriginal<typeof import('../primitives')>(),
    Menu: childrenOnly,
    MenuContent: childrenOnly,
    MenuTrigger: childrenOnly,
    MenuSeparator: () => null,
    MenuItem: ({ children, disabled, hint, onSelect }: { children: ReactNode; disabled?: boolean; hint?: ReactNode; onSelect: () => void }) => (
      <button disabled={disabled} onClick={onSelect}>{children}{hint && <span>{hint}</span>}</button>
    ),
    PopoverRoot: childrenOnly,
    PopoverTrigger: childrenOnly,
    PopoverContent: childrenOnly,
  }
})
vi.mock('../ui', () => ({
  EmptyState: () => null,
  ErrorNote: () => null,
  IconButton: () => null,
  Modal: ({ title, description, footer }: { title: string; description: string; footer: ReactNode }) => (
    <section role="dialog"><h2>{title}</h2><p>{description}</p>{footer}</section>
  ),
}))

const target: SshTarget = {
  id: 'remote', kind: 'ssh', name: 'hy-Ubuntu26', host: 'host', port: 22, username: 'user', auth: { kind: 'agent' },
  direct: { host: 'host', port: 47390, fingerprint: 'fingerprint', grantId: 'grant' },
}
it('账户设备不显示 Hub 内部域名，也不提供编辑和删除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const node: DirectTarget = {
    id: 'node-b', kind: 'direct', name: '书房电脑', host: 'dev1.203.0.113.9.qnhub.invalid', port: 16003, fingerprint: 'f',
    node: { memberId: 'b', name: '书房电脑' },
  }
  const original = useTargets.getState()
  const container = document.createElement('div')
  const root = createRoot(container)
  useTargets.setState({ targets: [node], states: { [node.id]: { id: node.id, state: 'ready' } } })
  try {
    await act(() => root.render(<TooltipProvider>
      <ProjectHostPicker selectedTarget={node} onChange={noop} actions={actions} disabled={false} />
      <TargetSectionHeader target={node} actions={actions} collapsed onToggle={noop} />
    </TooltipProvider>))
    expect(container.textContent).toContain('我的设备 · 自动选择局域网或 Hub')
    expect(container.textContent).not.toContain('qnhub.invalid')
    for (const label of ['编辑连接', '忘记已保存的密码', '删除连接']) expect(container.textContent).not.toContain(label)
    expect(container.textContent).toContain('断开并从侧栏移除')
  } finally {
    await act(() => root.unmount())
    useTargets.setState(original)
    vi.unstubAllGlobals()
  }
})

const noop = () => {}
const actions = { onAdd: noop, onEdit: noop, onSelect: noop, onConnect: noop, onDisconnect: noop, onForgetSecret: noop }

it('主机状态点在标题行末尾，展开时省略就绪文字', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useTargets.getState()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onToggle = vi.fn()
  const render = (collapsed: boolean) => root.render(
    <TooltipProvider>
      <SharedTooltip />
      <TargetSectionHeader target={target} actions={actions} collapsed={collapsed} onToggle={onToggle} />
    </TooltipProvider>,
  )
  const visibleStatus = () => container.querySelector('button[aria-expanded] + span:not(:has(*))')?.textContent
  const trailingDot = () => container.querySelector('button[aria-expanded]')?.parentElement?.lastElementChild

  try {
    useTargets.setState({ states: { [target.id]: { id: target.id, state: 'ready' } } })
    await act(() => render(true))
    expect(visibleStatus()).toBe('已就绪')
    expect(trailingDot()?.classList.contains('bg-qn-ok')).toBe(true)
    expect(trailingDot()?.getAttribute('aria-label')).toBe('已就绪')
    expect(trailingDot()?.classList.contains('animate-pulse')).toBe(false)

    await act(() => render(false))
    expect(visibleStatus()).toBeUndefined()
    expect(trailingDot()?.classList.contains('bg-qn-ok')).toBe(true)
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!
    expect(toggle.querySelector('.sr-only')?.textContent).toBe('已就绪')
    expect(toggle.closest('[title]')).toBeNull()
    vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 100, 200, 36))
    await act(() => toggle.focus())
    const tip = document.querySelector<HTMLElement>('[role="tooltip"]')
    expect(tip?.textContent).toBe('hy-Ubuntu26 · user@host · 直连加速')
    expect(tip?.dataset.side).toMatch(/^(top|bottom)$/)
    await act(() => toggle.click())
    expect(onToggle).toHaveBeenCalledOnce()

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'deploying' } } }))
    expect(visibleStatus()).toBe('部署中')
    expect(trailingDot()?.classList.contains('bg-qn-warn')).toBe(true)
    expect(trailingDot()?.classList.contains('animate-pulse')).toBe(true)

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'error' } } }))
    expect(trailingDot()?.classList.contains('bg-qn-danger')).toBe(true)
    expect(trailingDot()?.getAttribute('aria-label')).toBe('连接失败')

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'idle' } } }))
    expect(trailingDot()?.classList.contains('border-qn-muted')).toBe(true)
    expect(trailingDot()?.getAttribute('aria-label')).toBe('未连接')
  } finally {
    await act(() => root.unmount())
    container.remove()
    useTargets.setState(original)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('选中强制更新菜单项后，只有确认才提交目标 id', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const forceUpdate = vi.fn(async () => undefined)
  const original = useTargets.getState()
  useTargets.setState({ targets: [target], states: { [target.id]: { id: target.id, state: 'ready' } }, forceUpdate })
  const container = document.createElement('div')
  const root = createRoot(container)
  const findButton = (text: string) => Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
  const click = async (text: string) => {
    const button = findButton(text)
    expect(button).toBeDefined()
    await act(() => button?.click())
  }

  try {
    await act(() => root.render(<ProjectHostPicker selectedTarget={target} onChange={noop} actions={actions} disabled={false} />))
    expect(findButton('编辑连接')).toBeDefined()
    expect(findButton('强制更新 Server')).toBeUndefined()

    await act(() => root.render(<TooltipProvider>
      <TargetSectionHeader target={target} actions={actions} collapsed={false} onToggle={noop} />
      <ForceUpdateDialog />
    </TooltipProvider>))
    await click('强制更新 Server')
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('关闭该目标的终端')
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('定时唤醒和循环将丢失')
    expect(forceUpdate).not.toHaveBeenCalled()

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'ready', serverUpToDate: true } } }))
    expect(findButton('强制更新 Server已是当前版本')?.disabled).toBe(true)
    expect(findButton('强制更新')?.disabled).toBe(true)
    await click('强制更新')
    expect(forceUpdate).not.toHaveBeenCalled()
    await click('取消')
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'ready', serverUpToDate: false } } }))
    await click('强制更新 Server')
    await click('强制更新')
    expect(forceUpdate).toHaveBeenCalledExactlyOnceWith(target.id)
  } finally {
    await act(() => root.unmount())
    useTargets.setState(original)
    vi.unstubAllGlobals()
  }
})
