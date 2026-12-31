// @vitest-environment jsdom
import { act, useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SelectionLayer } from './SelectionLayer'

vi.mock('./ui', () => ({
  IconButton: ({ label, ...props }: ComponentProps<'button'> & { label: string }) =>
    <button aria-label={label} {...props} />,
}))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let textTop: number
const onAdd = vi.fn()

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  textTop = 100
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [new DOMRect(30, textTop, 150, 18)],
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onAdd.mockClear()
  await act(() => root.render(
    <SelectionLayer onAdd={onAdd}>
      <p data-chat-item="test" style={{ overflowX: 'visible', overflowY: 'visible' }}>要引用的一行文字</p>
    </SelectionLayer>,
  ))
  Object.defineProperties(host.firstElementChild!, {
    clientWidth: { value: 400 },
    clientHeight: { value: 260 },
  })
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  document.getSelection()?.removeAllRanges()
  Reflect.deleteProperty(Range.prototype, 'getClientRects')
  vi.unstubAllGlobals()
})

function toolbar(): HTMLElement | null {
  return host.querySelector('[data-qn-selection]')
}

async function selectMessage() {
  const paragraph = host.querySelector('p')!
  const range = document.createRange()
  range.selectNodeContents(paragraph)
  document.getSelection()!.addRange(range)
  await act(() => paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  expect(toolbar()).not.toBeNull()
  return paragraph
}

const nextFrame = () => act(async () => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
})

it('浏览器选区取消后收起工具条', async () => {
  await selectMessage()
  document.getSelection()!.removeAllRanges()
  document.dispatchEvent(new Event('selectionchange'))
  await nextFrame()
  expect(toolbar()).toBeNull()
})

it('正文移动时更新工具条位置，正文移出可视范围后关闭工具条', async () => {
  const paragraph = await selectMessage()
  const originalTop = toolbar()?.style.top
  textTop += 30
  paragraph.style.marginTop = '30px'
  await nextFrame()
  expect(toolbar()?.style.top).not.toBe(originalTop)
  textTop = -50
  host.firstElementChild!.dispatchEvent(new Event('scroll'))
  await nextFrame()
  expect(toolbar()).toBeNull()
})

it('评论输入时保留有效选区，正文被移除后关闭工具条', async () => {
  const paragraph = await selectMessage()
  await act(() => toolbar()!.querySelector('button')!.click())
  document.dispatchEvent(new Event('selectionchange'))
  await nextFrame()
  expect(document.getSelection()?.isCollapsed).toBe(true)
  expect(toolbar()?.querySelector('textarea')).not.toBeNull()
  paragraph.remove()
  await nextFrame()
  expect(toolbar()).toBeNull()
  expect(onAdd).not.toHaveBeenCalled()
})

it('点击对话区外的空白会关闭评论工具条', async () => {
  await selectMessage()
  await act(() => toolbar()!.querySelector('button')!.click())
  await act(() => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
  expect(toolbar()).toBeNull()
})

it('keeps a typed note when the user clicks away or the source leaves the view, and discards it on Escape', async () => {
  const typeNote = async () => {
    document.getSelection()!.removeAllRanges()
    await selectMessage()
    await act(() => toolbar()!.querySelector('button')!.click())
    const input = toolbar()!.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, ' 解释这里 ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return input
  }
  await typeNote()
  await act(() => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
  expect(toolbar()).toBeNull()
  expect(onAdd).toHaveBeenCalledExactlyOnceWith('要引用的一行文字', '解释这里')

  await typeNote()
  textTop = -50
  host.firstElementChild!.dispatchEvent(new Event('scroll'))
  await nextFrame()
  expect(toolbar()).toBeNull()
  expect(onAdd).toHaveBeenCalledTimes(2)

  textTop = 100
  const input = await typeNote()
  await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(toolbar()).toBeNull()
  expect(onAdd).toHaveBeenCalledTimes(2)
})

it('批注可留空，按 Enter 只添加原文', async () => {
  await selectMessage()
  await act(() => toolbar()!.querySelector('button')!.click())
  const input = toolbar()!.querySelector('textarea')!
  expect(input.placeholder).toBe('添加批注（可选）…')
  expect(toolbar()!.textContent).not.toContain('发送')
  await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(onAdd).toHaveBeenCalledExactlyOnceWith('要引用的一行文字', '')
  expect(toolbar()).toBeNull()
})

it('发送前先提交批注，Shift+Enter 换行，输入法选词时不发送', async () => {
  const calls: string[] = []
  function Chat() {
    const [count, setCount] = useState(0)
    return <SelectionLayer onAdd={() => setCount((value) => value + 1)} onSend={() => calls.push(host.querySelector('output')!.textContent!)}>
      <p style={{ overflowX: 'visible', overflowY: 'visible' }}>要引用的一行文字</p><output>{count}</output>
    </SelectionLayer>
  }
  await act(() => root.render(<Chat key="send" />))
  Object.defineProperties(host.firstElementChild!, { clientWidth: { value: 400 }, clientHeight: { value: 260 } })
  await selectMessage()
  await act(() => toolbar()!.querySelector('button')!.click())
  const press = (init: KeyboardEventInit) => act(() => {
    toolbar()!.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
  })
  await press({ shiftKey: true })
  await press({ ctrlKey: true, isComposing: true })
  expect(calls).toEqual([])
  expect(toolbar()).not.toBeNull()
  await press({ ctrlKey: true })
  expect(calls).toEqual(['1'])
  expect(toolbar()).toBeNull()
})

it('输入评论时标出原文，引用完成后取消标记和选区', async () => {
  const registry = new Map<string, Set<Range>>()
  vi.stubGlobal('Highlight', Set)
  vi.stubGlobal('CSS', { highlights: registry })
  await selectMessage()
  const annotate = toolbar()!.querySelector('button')!
  expect(annotate.textContent?.trim()).toBe('批注')
  await act(() => annotate.click())
  expect(registry.get('qn-chat-annotation')?.size).toBe(1)
  await act(() => [...toolbar()!.querySelectorAll('button')].find((button) => button.textContent?.startsWith('保存'))!.click())
  expect(onAdd).toHaveBeenCalledExactlyOnceWith('要引用的一行文字', '')
  expect(toolbar()).toBeNull()
  expect(registry.size).toBe(0)
  expect(document.getSelection()?.isCollapsed).toBe(true)
})

it('拖选链接文字后不打开链接，普通点击和键盘激活仍有效', async () => {
  const open = vi.fn()
  await act(() => root.render(
    <SelectionLayer onAdd={onAdd}>
      <a href="#file" onClick={open}>文件路径</a>
    </SelectionLayer>,
  ))
  const link = host.querySelector('a')!
  const click = (detail: number) => link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }))
  document.getSelection()!.selectAllChildren(link)
  expect(click(1)).toBe(false)
  expect(open).not.toHaveBeenCalled()
  click(0)
  document.getSelection()!.removeAllRanges()
  click(1)
  expect(open).toHaveBeenCalledTimes(2)
})

it('流式追加、收尾重排后保留反向选区和批注，原文改变后不再引用', async () => {
  const show = (text: string, complete = false) => act(() => root.render(
    <SelectionLayer onAdd={onAdd}>
      <div data-chat-item="reply" className="qn-markdown" style={{ overflowX: 'visible', overflowY: 'visible' }}>
        <p style={{ overflowX: 'visible', overflowY: 'visible' }}>{complete ? <strong>{text}</strong> : text}</p>
      </div>
    </SelectionLayer>,
  ))
  await show('第一段回复')
  const selection = document.getSelection()!
  const node = host.querySelector('p')!.firstChild!
  selection.setBaseAndExtent(node, 4, node, 1)
  await show('第一段回复还在继续')
  expect(selection.toString()).toBe('一段回')
  expect(selection.anchorOffset).toBe(4)
  expect(selection.focusOffset).toBe(1)
  await act(() => host.querySelector('p')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  expect(toolbar()).not.toBeNull()
  await show('第一段回复还在继续。', true)
  await nextFrame()
  expect(selection.toString()).toBe('一段回')
  expect(toolbar()).not.toBeNull()
  await act(() => toolbar()!.querySelector('button')!.click())
  await show('第一段回复还在继续。后文', true)
  await nextFrame()
  expect(toolbar()?.querySelector('textarea')).not.toBeNull()
  expect(selection.isCollapsed).toBe(true)
  await show('第二段文字已替换', true)
  await nextFrame()
  expect(toolbar()).toBeNull()
  expect(onAdd).not.toHaveBeenCalled()
})

it('左键按下后首个移动前恰好完成排版，仍从按下的字开始选择', async () => {
  const show = (complete: boolean) => act(() => root.render(
    <SelectionLayer onAdd={onAdd}>
      <div className="qn-markdown">{complete ? <p>流式正文</p> : <span>流式正文</span>}</div>
    </SelectionLayer>,
  ))
  await show(false)
  const selection = document.getSelection()!
  host.firstElementChild!.setAttribute('data-qn-select-scope', '')
  selection.collapse(host.querySelector('span')!.firstChild, 2)
  await show(true)
  expect(selection.anchorNode).toBe(host.querySelector('p')!.firstChild)
  expect(selection.anchorOffset).toBe(2)
  expect(selection.isCollapsed).toBe(true)
})
