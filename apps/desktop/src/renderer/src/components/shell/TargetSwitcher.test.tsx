// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { SshTarget } from '../../../../shared/backendApi'
import { useTargets } from '../../store/targets'
import { ForceUpdateDialog, TargetSectionHeader } from './TargetSwitcher'

vi.mock('../../lib/cn', () => ({ cn: (...classes: string[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../primitives', () => {
  const childrenOnly = ({ children }: { children: ReactNode }) => children
  return {
    Menu: childrenOnly,
    MenuContent: childrenOnly,
    MenuTrigger: childrenOnly,
    MenuSeparator: () => null,
    MenuItem: ({ children, onSelect }: { children: ReactNode; onSelect: () => void }) => (
      <button onClick={onSelect}>{children}</button>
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
}
const noop = () => {}
const actions = { onAdd: noop, onEdit: noop, onSelect: noop, onConnect: noop, onDisconnect: noop, onForgetSecret: noop }

it('主机状态点在标题行末尾，展开时省略就绪文字', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useTargets.getState()
  const container = document.createElement('div')
  const root = createRoot(container)
  const onToggle = vi.fn()
  const render = (collapsed: boolean) => root.render(
    <TargetSectionHeader target={target} actions={actions} collapsed={collapsed} onToggle={onToggle} />,
  )
  const visibleStatus = () => container.querySelector('button[aria-expanded] + span:not(:has(*))')?.textContent
  const trailingDot = () => container.querySelector('button[aria-expanded]')?.parentElement?.lastElementChild

  try {
    useTargets.setState({ states: { [target.id]: { id: target.id, state: 'ready' } } })
    await act(() => render(true))
    expect(visibleStatus()).toBe('已就绪')
    expect(trailingDot()?.classList.contains('bg-qn-ok')).toBe(true)
    expect(trailingDot()?.getAttribute('aria-label')).toBe('已就绪')

    await act(() => render(false))
    expect(visibleStatus()).toBeUndefined()
    expect(trailingDot()?.classList.contains('bg-qn-ok')).toBe(true)
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!
    expect(toggle.querySelector('.sr-only')?.textContent).toBe('已就绪')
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
    useTargets.setState(original)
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
  const click = async (text: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
    expect(button).toBeDefined()
    await act(() => button?.click())
  }

  try {
    await act(() => root.render(<>
      <TargetSectionHeader target={target} actions={actions} collapsed={false} onToggle={noop} />
      <ForceUpdateDialog />
    </>))
    await click('强制更新 Server')
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('关闭该目标的终端')
    expect(forceUpdate).not.toHaveBeenCalled()
    await click('取消')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(forceUpdate).not.toHaveBeenCalled()

    await click('强制更新 Server')
    await click('强制更新')
    expect(forceUpdate).toHaveBeenCalledExactlyOnceWith(target.id)
  } finally {
    await act(() => root.unmount())
    useTargets.setState(original)
    vi.unstubAllGlobals()
  }
})
