// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clampSelection, confineTextSelection, selectionScope } from './selectionScope'

const el = (id: string) => document.getElementById(id)!

beforeEach(() => {
  document.body.innerHTML = `
    <aside><div id="side" style="overflow-y:auto"><p id="side-text">侧栏</p></div></aside>
    <main><h1 id="title">标题</h1><div id="chat" style="overflow-y:auto">
      <p id="first">第一段</p><pre id="code" style="overflow-y:auto">代码</pre></div><footer id="footer"><b>底栏</b></footer></main>
    <div id="doc" style="overflow-y:auto"><p id="doc-text">文档</p></div>
    <div role="dialog" id="dialog"><p id="note">说明</p><div style="overflow-y:auto"><p id="detail">详情</p></div></div>
    <textarea id="input"></textarea>`
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
})

describe('选区范围', () => {
  it('取最外层滚动区，弹窗整体算一处，标题只选自身，空白处没有范围', () => {
    expect(selectionScope(el('code'))).toBe(el('chat'))
    expect(selectionScope(el('detail'))).toBe(el('dialog'))
    expect(selectionScope(el('title'))).toBe(el('title'))
    expect(selectionScope(el('footer'))).toBeNull()
  })

  it('越界的一端收回到最近的边界并保留方向，范围内的选区不变', () => {
    const selection = document.getSelection()!
    const doc = el('doc')
    selection.setBaseAndExtent(el('doc-text').firstChild!, 1, el('side-text').firstChild!, 0)
    clampSelection(selection, doc)
    expect([selection.anchorNode, selection.anchorOffset]).toEqual([el('doc-text').firstChild, 1])
    expect([selection.focusNode, selection.focusOffset]).toEqual([doc, 0])

    selection.setBaseAndExtent(el('side-text').firstChild!, 0, el('doc-text').firstChild!, 1)
    clampSelection(selection, el('side'))
    expect([selection.focusNode, selection.focusOffset]).toEqual([el('side'), el('side').childNodes.length])

    const setBaseAndExtent = vi.spyOn(selection, 'setBaseAndExtent')
    clampSelection(selection, el('side'))
    expect(setBaseAndExtent).not.toHaveBeenCalled()
    setBaseAndExtent.mockRestore()
  })
})

describe('拖选限定', () => {
  const fire = (target: Element, type: string) =>
    target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, button: 0 }), { pointerType: 'mouse' }))
  let stop: () => void

  beforeEach(() => {
    // jsdom 没有布局，指针越界后的取点由真实浏览器验证。
    document.elementFromPoint = () => null
    stop = confineTextSelection(document)
  })
  afterEach(() => stop())

  it('拖动期间只开放起选面板，松手后收回选区并还原', () => {
    fire(el('doc-text'), 'pointerdown')
    fire(el('doc-text'), 'selectstart')
    expect(document.body.classList.contains('qn-selecting')).toBe(false)
    fire(el('doc-text'), 'pointermove')
    expect(document.body.classList.contains('qn-selecting')).toBe(true)
    expect(el('doc').hasAttribute('data-qn-select-scope')).toBe(true)

    const selection = document.getSelection()!
    selection.setBaseAndExtent(el('doc-text').firstChild!, 2, el('side-text').firstChild!, 0)
    fire(el('side-text'), 'pointerup')
    expect(selection.toString()).toBe('文档')
    expect(document.body.classList.contains('qn-selecting')).toBe(false)
    expect(el('doc').hasAttribute('data-qn-select-scope')).toBe(false)
  })

  it('按下后正文被替换仍使用原面板，拖动中面板卸载也不会让后续文字无法选中', () => {
    const chat = el('chat')
    fire(el('first'), 'pointerdown')
    fire(el('first'), 'selectstart')
    el('first').remove()
    fire(el('code'), 'pointermove')
    expect(chat.hasAttribute('data-qn-select-scope')).toBe(true)
    chat.remove()
    const selection = document.getSelection()!
    selection.selectAllChildren(el('doc-text'))
    fire(el('doc-text'), 'pointerup')
    expect(selection.toString()).toBe('文档')
    expect(chat.hasAttribute('data-qn-select-scope')).toBe(false)
    expect(document.body.classList.contains('qn-selecting')).toBe(false)

    fire(el('doc-text'), 'pointerdown')
    fire(el('doc-text'), 'selectstart')
    fire(el('doc-text'), 'pointermove')
    expect(el('doc').hasAttribute('data-qn-select-scope')).toBe(true)
    fire(el('doc-text'), 'pointercancel')
    expect(document.body.classList.contains('qn-selecting')).toBe(false)
  })

  it('输入框内拖选和没有起选文字的拖动不介入', () => {
    fire(el('input'), 'pointerdown')
    fire(el('input'), 'selectstart')
    fire(el('input'), 'pointermove')
    expect(document.body.classList.contains('qn-selecting')).toBe(false)
    fire(el('doc-text'), 'pointerdown')
    fire(el('doc-text'), 'pointermove')
    expect(document.body.classList.contains('qn-selecting')).toBe(false)
  })
})
