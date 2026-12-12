// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatLibrary } from './ChatLibrary'

let root: ReturnType<typeof createRoot>
let host: HTMLElement
const onInsert = vi.fn()
const onCopy = vi.fn(async () => true)
const props = { targetId: 'local', cwd: '/project', items: [
  { id: 'a', kind: 'agent' as const, streaming: false, text: '/help\n<script>hello()</script>' },
], onInsert, onCopy }

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', window.localStorage)
  localStorage.clear()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(() => root.render(<ChatLibrary {...props} />))
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function button(label: string) {
  const node = Array.from(document.querySelectorAll('button')).find((e) => e.textContent === label || e.getAttribute('aria-label') === label)
  if (!node) throw new Error('missing button ' + label)
  return node
}
async function click(label: string) { await act(async () => button(label).click()) }

const body = () => document.querySelector('textarea')!
async function fill(selector: string, value: string) {
  const element = document.querySelector(selector)!
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(() => {
    set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('手动保存回复，查看历史版本并引用原文，不渲染代码或自动发送', async () => {
  await click('项目记忆与产物')
  await click('项目产物')
  await click('从回复保存')
  await click(props.items[0]!.text)
  expect(localStorage.length).toBe(0)
  expect(document.querySelector('script')).toBeNull()
  await click('保存')
  expect(localStorage.length).toBe(1)
  await fill('textarea', 'version 2')
  await click('保存为新版本')
  await click('上一个版本')
  expect(body().value).toBe(props.items[0]!.text)
  await click('复制')
  expect(onCopy).toHaveBeenCalledWith(props.items[0]!.text, expect.any(HTMLElement))
  expect(onInsert).not.toHaveBeenCalled()
  await click('引用到草稿')
  expect(onInsert).toHaveBeenCalledWith('> /help\n> <script>hello()</script>')
  expect(document.querySelector('dialog')).toBeNull()
})

it('记忆跨会话保留，打开期间切换项目或配对电脑不会泄露原文', async () => {
  await click('项目记忆与产物')
  await click('新建记忆')
  await fill('input', '说明')
  await fill('textarea', '项目私有文字')
  await click('保存')
  await act(() => root.render(<ChatLibrary {...props} cwd="/other" />))
  expect(document.querySelector('dialog')).toBeNull()
  await click('项目记忆与产物')
  expect(document.body.textContent).not.toContain('项目私有文字')
  await act(() => root.render(<ChatLibrary {...props} desktopId={null} />))
  expect(host.querySelector('button')).toBeNull()
  await act(() => root.render(<ChatLibrary {...props} items={[]} />))
  await click('项目记忆与产物')
  expect(document.body.textContent).toContain('项目私有文字')
  document.querySelector<HTMLButtonElement>('.qn-library-list button')!.focus()
  await act(() => (document.activeElement as HTMLButtonElement).click())
  await click('删除资料')
  await click('取消')
  expect(body().value).toBe('项目私有文字')
  await click('删除资料')
  await click('确认删除')
  expect(localStorage.length).toBe(0)
})
