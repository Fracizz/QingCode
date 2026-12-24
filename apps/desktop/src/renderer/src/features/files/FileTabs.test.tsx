// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SANDBOX_IMAGE_ROOT } from '@qn/codex-client'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { canRevealInExplorer, revealInExplorer } from '../explorer/revealInExplorer'
import { FileTabs } from './FileTabs'
import { createTab } from './filesModel'
import { useFiles } from './filesStore'

vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))
vi.mock('../explorer/revealInExplorer', () => ({
  canRevealInExplorer: vi.fn((_targetId: string, path: string) => path.startsWith('/repo/')),
  revealInExplorer: vi.fn(),
}))
vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }))
vi.mock('../../lib/cn', () => ({ cn: (...classes: string[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../../components/ui', () => ({ IconButton: () => null }))
vi.mock('radix-ui', () => ({
  ContextMenu: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Trigger: ({ children }: { children: ReactNode }) => children,
  },
}))
vi.mock('../../components/primitives', () => ({
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, disabled, onSelect }: { children: ReactNode; disabled?: boolean; onSelect: () => void }) =>
    <button disabled={disabled} onClick={onSelect}>{children}</button>,
  ContextMenuSeparator: () => null,
}))

it.each([
  ['关闭标签', ['left', 'right', 'outside']],
  ['关闭其他标签', ['middle', 'outside']],
  ['关闭左侧标签', ['middle', 'right', 'outside']],
  ['关闭右侧标签', ['left', 'middle', 'outside']],
  ['关闭全部标签', ['outside']],
])('%s按菜单所属标签和当前面板的顺序处理', async (label, remaining) => {
  const visible = ['left', 'middle', 'right'].map((id) =>
    createTab({ kind: 'file', targetId: 'local', path: `/project/${id}.ts` }, id))
  const outside = createTab({ kind: 'file', targetId: 'local', path: '/other/outside.ts' }, 'outside')
  useFiles.setState({ tabs: [...visible, outside], activeId: 'left' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const action = (tab: Element | undefined, name: string) => {
    const button = Array.from(tab?.parentElement?.querySelectorAll('button') ?? [])
      .find((item) => item.textContent?.trim() === name)
    expect(button).toBeDefined()
    return button!
  }
  try {
    await act(() => root.render(<FileTabs tabs={visible} activeId={undefined} />))
    const [left, middle, right] = host.querySelectorAll('[role="tab"]')
    expect(action(left, '关闭左侧标签').disabled).toBe(true)
    expect(action(right, '关闭右侧标签').disabled).toBe(true)
    await act(() => action(middle, label).click())
    expect(useFiles.getState().tabs.map((tab) => tab.id)).toEqual(remaining)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useFiles.getState().closeAll()
    vi.unstubAllGlobals()
  }
})

it('右键复制所属标签的文件名和完整路径，审阅标签不提供', async () => {
  const path = 'D:\\docs\\客户网络.pdf'
  const tabs = [
    createTab({ kind: 'file', targetId: 'local', path }, 'file'),
    createTab({ kind: 'review', targetId: 'local', cwd: '/repo', chat: 'chat', files: [] }, 'review'),
  ]
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<FileTabs tabs={tabs} activeId={undefined} />))
    const [file, review] = Array.from(host.querySelectorAll('[role="tab"]'), (tab) =>
      Array.from(tab.parentElement!.querySelectorAll('button')))
    const click = (label: string) => act(async () => file!.find((item) => item.textContent === label)!.click())
    await click('复制文件名')
    expect(copyText).toHaveBeenLastCalledWith('客户网络.pdf')
    expect(useTargets.getState().notice).toBe('已复制文件名')
    await click('复制文件路径')
    expect(copyText).toHaveBeenLastCalledWith(path)
    expect(useTargets.getState().notice).toBe('已复制路径')
    vi.mocked(copyText).mockResolvedValueOnce(false)
    await click('复制文件名')
    expect(useTargets.getState().notice).toBe('复制失败')
    expect(review!.some((item) => item.textContent?.startsWith('复制'))).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState({ notice: null })
    vi.unstubAllGlobals()
  }
})

it('右键在资源管理器中定位，仅当前项目内的文件标签提供', async () => {
  const tabs = [
    createTab({ kind: 'file', targetId: 'local', path: '/repo/a.ts' }, 'file'),
    createTab({ kind: 'file', targetId: 'local', path: '/other/b.ts' }, 'outside'),
    createTab({ kind: 'diff', targetId: 'local', cwd: '/repo', path: '/repo/a.ts' }, 'diff'),
    createTab({ kind: 'review', targetId: 'local', cwd: '/repo', chat: 'chat', files: [] }, 'review'),
  ]
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<FileTabs tabs={tabs} activeId={undefined} />))
    const items = Array.from(host.querySelectorAll('[role="tab"]'), (tab) =>
      Array.from(tab.parentElement!.querySelectorAll('button')).find((item) => item.textContent === '在资源管理器中定位'))
    expect(items.map(Boolean)).toEqual([true, false, false, false])
    expect(canRevealInExplorer).toHaveBeenCalledWith('local', '/other/b.ts')
    await act(() => items[0]!.click())
    expect(revealInExplorer).toHaveBeenCalledExactlyOnceWith('local', '/repo/a.ts')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('右键在系统文件管理器中显示，项目外的本机文件也提供，远程、沙箱和差异标签不提供', async () => {
  const path = 'D:\\docs\\发布说明.md'
  const tabs = [
    createTab({ kind: 'file', targetId: 'local', path }, 'file'),
    createTab({ kind: 'file', targetId: 'remote', path: '/repo/a.ts' }, 'remote'),
    createTab({ kind: 'file', targetId: 'local', path: `${SANDBOX_IMAGE_ROOT}/a.md` }, 'sandbox'),
    createTab({ kind: 'diff', targetId: 'local', cwd: '/repo', path: '/repo/a.ts' }, 'diff'),
  ]
  const openLocalPath = vi.fn(async () => 'revealed' as const)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { platform: 'win32', openLocalPath })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<FileTabs tabs={tabs} activeId={undefined} />))
    const items = Array.from(host.querySelectorAll('[role="tab"]'), (tab) =>
      Array.from(tab.parentElement!.querySelectorAll('button')).find((item) => item.textContent === '在文件资源管理器中显示'))
    expect(items.map(Boolean)).toEqual([true, false, false, false])
    await act(async () => items[0]!.click())
    expect(openLocalPath).toHaveBeenCalledExactlyOnceWith(path, 'reveal')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
