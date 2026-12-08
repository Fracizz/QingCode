// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useSettings } from '../settings/settingsStore'
import { TerminalShortcutBar } from './TerminalShortcutBar'
import { terminalKeyForEvent } from './terminalShortcutBarState'

const initial = useSettings.getState()
const bar = {
  keys: [
    { id: 'a', name: '压缩', text: '/compact', enter: true, shortcut: 'Ctrl+Alt+1' },
    { id: 'b', name: '', text: 'git status', enter: false, shortcut: '' },
    { id: 'c', name: '隐藏', text: 'ls', enter: true, shortcut: '' },
  ],
  hidden: ['c'],
  collapsed: false,
}

afterEach(() => {
  useSettings.setState(initial, true)
  document.body.innerHTML = ''
})

it('栏中按顺序显示未隐藏的键，点击发送到本终端，不可写时置灰', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useSettings.setState({ settings: { ...initial.settings, terminalShortcuts: bar } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onKey = vi.fn()
  const render = (disabled: boolean) => act(() => root.render(
    <TooltipProvider><TerminalShortcutBar disabled={disabled} onKey={onKey} /></TooltipProvider>,
  ))
  await render(false)
  const toolbar = host.querySelector('[role="toolbar"]')!
  const keys = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button[aria-keyshortcuts], button[aria-label*="·"]'))
  expect(keys.map((button) => button.textContent)).toEqual(['压缩', 'git status'])
  const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  keys[0]!.dispatchEvent(press)
  // 按下时阻止默认行为，焦点留在 xterm。
  expect(press.defaultPrevented).toBe(true)
  await act(() => keys[0]!.click())
  expect(onKey).toHaveBeenCalledWith(bar.keys[0])

  await render(true)
  const disabled = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button[aria-label*="·"]'))
  expect(disabled.every((button) => button.disabled)).toBe(true)
  await act(() => root.unmount())
})

it('没有自定义键时提供添加入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(() => root.render(<TooltipProvider><TerminalShortcutBar disabled={false} onKey={() => {}} /></TooltipProvider>))
  expect(host.textContent).toContain('添加终端快捷键')
  await act(() => root.unmount())
})

it('终端内组合键按 code 匹配自定义键，未绑定或输入法组合中不匹配', () => {
  const event = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)
  expect(terminalKeyForEvent(event({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true }), bar)?.id).toBe('a')
  expect(terminalKeyForEvent(event({ key: '2', code: 'Digit2', ctrlKey: true, altKey: true }), bar)).toBeNull()
  expect(terminalKeyForEvent(event({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true, isComposing: true }), bar)).toBeNull()
})
