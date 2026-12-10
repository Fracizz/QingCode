// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalShortcutBar } from '../../../../shared/terminalShortcuts'
import { TooltipProvider } from '../../components/primitives'
import { useSettings } from './settingsStore'
import { TerminalShortcutManagerHost } from './TerminalShortcutManager'
import { TerminalShortcutsSetting } from './TerminalShortcutsSetting'
import { closeTerminalShortcutManager, openTerminalShortcutManager, useTerminalShortcutManager } from './terminalShortcutManagerState'

const initial = useSettings.getState()
const bar: TerminalShortcutBar = {
  keys: Array.from({ length: 9 }, (_, index) => ({ id: `k${index}`, name: `键${index}`, text: `/cmd${index}`, enter: true, shortcut: '' })),
  hidden: ['k8'],
  collapsed: false,
}

afterEach(() => {
  closeTerminalShortcutManager()
  useSettings.setState(initial, true)
  document.body.innerHTML = ''
})

function setup() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  // 乐观写入设置仓库即可，不走 backend 落盘。
  const update = vi.fn(async (patch: { terminalShortcuts?: TerminalShortcutBar }) => {
    useSettings.setState((state) => ({ settings: { ...state.settings, ...patch } }))
  })
  useSettings.setState({ settings: { ...initial.settings, terminalShortcuts: bar }, update } as never)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  return { root, update }
}

const keys = () => useSettings.getState().settings.terminalShortcuts?.keys ?? []
const button = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
  .find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name)
const rows = () => Array.from(document.querySelectorAll<HTMLLIElement>('[data-key-id]')).map((row) => row.dataset.keyId)
const change = (element: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}
const nameInput = () => document.querySelector<HTMLInputElement>('form input')!

it('设置页只显示摘要与前几个键，点击打开管理弹窗并选中该键', async () => {
  const { root } = setup()
  await act(() => root.render(<TooltipProvider><TerminalShortcutsSetting /><TerminalShortcutManagerHost /></TooltipProvider>))
  expect(document.querySelectorAll('[role="group"] button')).toHaveLength(7)
  expect(button('+3 个')).toBeTruthy()
  await act(() => button('编辑终端快捷键 键2')!.click())
  expect(useTerminalShortcutManager.getState().open).toBe(true)
  expect(rows()).toHaveLength(9)
  expect(nameInput().value).toBe('键2')
  await act(() => root.unmount())
})

it('搜索时过滤并禁止排序；切换前提示未保存修改，可放弃', async () => {
  const { root } = setup()
  await act(() => root.render(<TooltipProvider><TerminalShortcutManagerHost /></TooltipProvider>))
  await act(() => openTerminalShortcutManager())
  expect(nameInput().value).toBe('键0')

  await act(() => change(document.querySelector<HTMLInputElement>('input[type="search"]')!, 'cmd3'))
  expect(rows()).toEqual(['k3'])
  expect(button('拖动排序 键3')!.disabled).toBe(true)
  await act(() => change(document.querySelector<HTMLInputElement>('input[type="search"]')!, ''))

  await act(() => change(nameInput(), '改过'))
  await act(() => document.querySelector<HTMLButtonElement>('[data-key-id="k4"] button[aria-current], [data-key-id="k4"] button:not([aria-label])')!.click())
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('有未保存的修改')
  expect(nameInput().value).toBe('改过')
  await act(() => button('放弃修改')!.click())
  expect(nameInput().value).toBe('键4')
  expect(keys()[0]!.name).toBe('键0')
  await act(() => root.unmount())
})

it('添加的新键排在末尾并被选中；删除需二次确认后选中下一项', async () => {
  const { root, update } = setup()
  await act(() => root.render(<TooltipProvider><TerminalShortcutManagerHost /></TooltipProvider>))
  await act(() => openTerminalShortcutManager('new'))
  expect(button('添加')!.disabled).toBe(true)
  const inputs = document.querySelectorAll<HTMLInputElement>('form input')
  await act(() => {
    change(inputs[0]!, '状态')
    change(inputs[1]!, 'git status')
  })
  await act(() => button('添加')!.click())
  expect(update).toHaveBeenCalledTimes(1)
  expect(keys().at(-1)).toMatchObject({ name: '状态', text: 'git status', enter: true })
  expect(nameInput().value).toBe('状态')
  expect(document.querySelector(`[data-key-id="${keys().at(-1)!.id}"] [aria-current]`)).toBeTruthy()

  await act(() => document.querySelector<HTMLButtonElement>('[data-key-id="k1"] button:not([aria-label])')!.click())
  await act(() => button('删除终端快捷键 键1')!.click())
  expect(keys()).toHaveLength(10)
  await act(() => button('确认删除')!.click())
  expect(keys().map((key) => key.id)).not.toContain('k1')
  expect(nameInput().value).toBe('键2')
  await act(() => root.unmount())
})
