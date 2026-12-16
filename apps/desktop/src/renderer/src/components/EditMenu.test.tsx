// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ContextMenu } from 'radix-ui'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EditMenu } from './EditMenu'
import { ContextMenuContent, ContextMenuItem } from './primitives'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const paste = vi.fn(async () => {})
const execCommand = vi.fn(() => true)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    pointerType: string
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerType = init.pointerType ?? '' }
  })
  window.qn = { platform: 'win32', paste } as unknown as typeof window.qn
  document.execCommand = execCommand
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  document.getSelection()?.removeAllRanges()
  Reflect.deleteProperty(window, 'qn')
  Reflect.deleteProperty(document, 'execCommand')
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const render = (children: ReactNode) => act(() => root.render(<><EditMenu />{children}</>))
const rightClick = (element: Element) => act(() => {
  element.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, pointerType: 'mouse' }))
})
const menus = () => [...document.querySelectorAll('[role="menu"]')]
const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes(label))
const key = (name: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })

it('输入框右键可粘贴和全选，期间输入框不失焦', async () => {
  const blur = vi.fn()
  await render(<input defaultValue="内容" onBlur={blur} />)
  const input = host.querySelector('input')!
  await rightClick(input)
  expect(document.activeElement).toBe(input)
  expect(item('剪切')!.hasAttribute('data-disabled')).toBe(true)
  await act(() => item('粘贴')!.click())
  expect(paste).toHaveBeenCalledOnce()
  expect(menus()).toHaveLength(0)

  await rightClick(input)
  await act(() => item('全选')!.click())
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2])
  await rightClick(input)
  await act(() => item('剪切')!.click())
  expect(execCommand).toHaveBeenCalledWith('cut')
  expect(blur).not.toHaveBeenCalled()
})

it('只读输入框仅可复制，密码不可复制，非文本控件和终端不接管', async () => {
  await render(<>
    <input readOnly defaultValue="只读" />
    <input type="password" defaultValue="secret" />
    <input type="checkbox" />
    <div className="xterm"><textarea /></div>
  </>)
  const [readOnly, password, checkbox] = host.querySelectorAll('input')
  readOnly!.select()
  await rightClick(readOnly!)
  expect(item('粘贴')!.hasAttribute('data-disabled')).toBe(true)
  expect(item('复制')!.hasAttribute('data-disabled')).toBe(false)
  password!.select()
  await rightClick(password!)
  expect(item('复制')!.hasAttribute('data-disabled')).toBe(true)
  expect(item('粘贴')!.hasAttribute('data-disabled')).toBe(false)
  for (const element of [checkbox!, host.querySelector('textarea')!]) {
    await rightClick(element)
    expect(menus()).toHaveLength(0)
  }
})

it('列表行内的输入框只打开编辑菜单', async () => {
  await render(
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild><div><input /></div></ContextMenu.Trigger>
      <ContextMenuContent><ContextMenuItem>重命名</ContextMenuItem></ContextMenuContent>
    </ContextMenu.Root>,
  )
  await rightClick(host.querySelector('input')!)
  expect(menus()).toHaveLength(1)
  expect(item('粘贴')).toBeTruthy()
  expect(item('重命名')).toBeUndefined()
})

it('方向键和回车可操作，Esc 只关菜单', async () => {
  const keydown = vi.fn()
  await render(<div onKeyDown={keydown}><input /></div>)
  const input = host.querySelector('input')!
  await rightClick(input)
  await key('ArrowDown')
  await key('Enter')
  expect(paste).toHaveBeenCalledOnce()
  await rightClick(input)
  await key('Escape')
  expect(menus()).toHaveLength(0)
  expect(keydown).not.toHaveBeenCalled()
})

it('选中文字上右键只提供复制，没有选区时不弹菜单', async () => {
  await render(<p>一段文字</p>)
  const text = host.querySelector('p')!
  await rightClick(text)
  expect(menus()).toHaveLength(0)
  document.getSelection()!.selectAllChildren(text)
  await rightClick(text)
  expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1)
  expect(item('复制')).toBeTruthy()
})
