// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { receiveProjectMentions } from '../composer/projectMention'
import { subscribeOpen, type OpenRequest } from '../workspace/openers'
import { currentTerminalScope, useTerminalDock } from './dockState'
import TerminalView from './TerminalView'

const mounted = vi.hoisted(() => ({ previewFile: null as null | ((location: { path: string }) => void) }))
const session = vi.hoisted(() => ({
  selection: vi.fn(() => ''),
  copy: vi.fn(async () => {}),
  copyVisibleOutput: vi.fn(async () => true),
  paste: vi.fn(async () => {}),
  selectAll: vi.fn(),
  scrollToBottom: vi.fn(),
  canClearOutput: vi.fn(() => true),
  clearOutput: vi.fn(() => true),
  fillText: vi.fn((_text: string) => true),
  insertNewline: vi.fn(),
  setVisible() {},
  setFont() {},
  setGpuAcceleration() {},
  dispose() {},
}))

vi.mock('./terminalSession', async (importOriginal) => {
  const original = await importOriginal<typeof import('./terminalSession')>()
  return {
    ...original,
    mountTerminalSession: (host: HTMLDivElement, _targetId: string, info: TermInfo, onStatus: (status: ReturnType<typeof original.initialTerminalStatus>) => void,
      _search: unknown, _selection: unknown, previewFile: (location: { path: string }) => void) => {
      mounted.previewFile = previewFile
      const textarea = host.appendChild(document.createElement('textarea'))
      textarea.setAttribute('aria-label', '终端输入')
      return { ...session, setReady: (writable: boolean) => onStatus({ ...original.initialTerminalStatus(info), writable }) }
    },
  }
})

it('终端右键复制菜单打开时的选区，并按终端状态提供其他操作', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'pty', cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
  }
  const render = (ready: boolean, visible = true) => act(() => root.render(
    <TooltipProvider>
      <TerminalView targetId="host" cwd={info.cwd} info={info} ready={ready} visible={visible} actionsHost={null} />
    </TooltipProvider>,
  ))
  const openMenu = async () => {
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="终端输入"]')!
    const forwardMouse = vi.fn()
    input.addEventListener('mousedown', forwardMouse, { once: true })
    const rightDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
    await act(() => input.dispatchEvent(rightDown))
    expect(rightDown.defaultPrevented).toBe(true)
    expect(forwardMouse).not.toHaveBeenCalled()
    input.removeEventListener('mousedown', forwardMouse)
    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
    await act(() => input.dispatchEvent(contextMenu))
    expect(contextMenu.defaultPrevented).toBe(true)
  }
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((element) => element.textContent?.startsWith(label))!
  const choose = (label: string) => act(() => item(label).click())
  const quote = vi.fn()
  const stopReceiving = receiveProjectMentions('host', info.cwd, { mention() {}, quote })

  try {
    await render(true)
    await openMenu()
    expect(item('复制').getAttribute('aria-disabled')).toBe('true')
    expect(item('添加到对话').getAttribute('aria-disabled')).toBe('true')
    await choose('粘贴')
    expect(session.paste).toHaveBeenCalledOnce()
    await openMenu()
    await choose('换行')
    expect(session.insertNewline).toHaveBeenCalledOnce()

    session.selection.mockReturnValue('  中文\n输出  ')
    await openMenu()
    session.selection.mockReturnValue('')
    await choose('复制')
    expect(session.copy).toHaveBeenCalledExactlyOnceWith('  中文\n输出  ')

    session.selection.mockReturnValue('  引用  ')
    await openMenu()
    await choose('添加到对话')
    expect(quote).toHaveBeenCalledExactlyOnceWith('引用')

    await render(false)
    session.canClearOutput.mockReturnValue(false)
    await openMenu()
    expect(item('粘贴').getAttribute('aria-disabled')).toBe('true')
    expect(item('换行').getAttribute('aria-disabled')).toBe('true')
    expect(item('清屏').getAttribute('aria-disabled')).toBe('true')
    await choose('复制可见输出')
    expect(session.copyVisibleOutput).toHaveBeenCalledOnce()

    await openMenu()
    await choose('全选')
    expect(session.selectAll).toHaveBeenCalledOnce()

    await openMenu()
    await choose('回到最新输出')
    expect(session.scrollToBottom).toHaveBeenCalledOnce()

    session.canClearOutput.mockReturnValue(true)
    await openMenu()
    await choose('清屏')
    expect(session.clearOutput).toHaveBeenCalledOnce()

    await openMenu()
    await choose('搜索终端输出')
    expect(document.activeElement).toBe(host.querySelector('input[aria-label="搜索终端输出"]'))

    await openMenu()
    await render(false, false)
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await render(false)
    expect(document.querySelector('[role="menu"]')).toBeNull()
  } finally {
    stopReceiving()
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('Agent 终端的「添加到对话」把选区填入该终端的输入框，不进主对话草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'agent', cwd: '/work', shell: '/bin/sh', args: [], pid: 2,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude' },
  }
  const quote = vi.fn()
  const stopReceiving = receiveProjectMentions('host', info.cwd, { mention() {}, quote })
  session.fillText.mockClear()
  try {
    await act(() => root.render(
      <TooltipProvider>
        <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={null} />
      </TooltipProvider>,
    ))
    session.selection.mockReturnValue('  第一行\n第二行  ')
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="终端输入"]')!
    await act(() => input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) => element.textContent?.startsWith('添加到对话'))!
    await act(() => item.click())
    expect(session.fillText).toHaveBeenCalledExactlyOnceWith('第一行\n第二行')
    expect(quote).not.toHaveBeenCalled()
  } finally {
    stopReceiving()
    session.selection.mockReturnValue('')
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端最大化（终端对话）时预览文件在终端旁打开，不还原终端露出主聊', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'agent', cwd: '/work', shell: '/bin/sh', args: [], pid: 3,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude' },
  }
  const scope = currentTerminalScope(useCodex.getState())
  const dock = useTerminalDock.getState()
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { ...dock.preferences, [scope]: { expanded: true } } })
  useDock.getState().setView('files')
  const opened: OpenRequest[] = []
  const stop = subscribeOpen((req) => { opened.push(req) })
  try {
    await act(() => root.render(
      <TooltipProvider>
        <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={null} />
      </TooltipProvider>,
    ))
    await act(() => mounted.previewFile!({ path: '/work/a.png' }))
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)
    expect(useDock.getState().view).toBe('chat')
    expect(opened).toContainEqual(expect.objectContaining({ kind: 'file', targetId: 'host', path: '/work/a.png' }))
  } finally {
    stop()
    useTerminalDock.setState({ openScopes: dock.openScopes, preferences: dock.preferences })
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
