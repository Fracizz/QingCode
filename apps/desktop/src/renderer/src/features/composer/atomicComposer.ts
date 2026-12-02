import { Compartment, EditorState, RangeSet, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, placeholder, type DecorationSet } from '@codemirror/view'
import { history, historyKeymap, standardKeymap } from '@codemirror/commands'
import { useLayoutEffect, useRef, type RefObject } from 'react'

/** 文档保留发送用的原文，引用节点只负责显示；点击交给当前草稿的附件/技能操作。 */
class ReferenceWidget extends WidgetType {
  constructor(readonly source: HTMLElement, readonly label: string, readonly signature: string) { super() }
  override eq(other: ReferenceWidget) { return this.source === other.source && this.label === other.label && this.signature === other.signature }
  toDOM() {
    const el = document.createElement('span')
    el.className = this.source.classList.contains('qn-composer-skill-reference') ? 'qn-user-skill' : 'qn-user-attachment'
    el.dataset.composerReference = this.source.dataset.inlineCode
    for (const name of ['role', 'aria-label', 'aria-haspopup', 'tabindex', 'data-qn-tip']) {
      const value = this.source.getAttribute(name)
      if (value !== null) el.setAttribute(name, value)
    }
    const icon = this.source.querySelector('svg')
    if (icon) el.append(icon.cloneNode(true))
    el.append(this.label)
    if (this.source.getAttribute('role') === 'button') {
      el.addEventListener('click', () => this.source.click())
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Backspace' || event.key === 'Delete') {
          if (!this.source.dispatchEvent(new KeyboardEvent('keydown', event))) event.preventDefault()
          return
        }
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        this.source.click()
      })
    }
    return el
  }
}

const setReferences = StateEffect.define<DecorationSet>()
const references = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setReferences)) return effect.value
    return value.map(tr.changes)
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
})

function readReferences(source: HTMLElement | null) {
  let offset = 0
  const ranges = []
  for (const node of source?.children ?? []) {
    const part = node as HTMLElement
    const token = part.dataset.inlineCode
    const end = offset + (part.textContent?.length ?? 0)
    if (token && end > offset) {
      const label = part.querySelector<HTMLElement>('[data-label]')?.dataset.label ?? token
      const widget = new ReferenceWidget(part, label, [token, part.getAttribute('role'), part.getAttribute('aria-label'),
        part.getAttribute('data-qn-tip'), part.querySelector('svg')?.getAttribute('class')].join('\n'))
      ranges.push(Decoration.replace({ widget }).range(offset, end))
    }
    offset = end
  }
  return Decoration.set(ranges)
}

/** 恢复旧草稿或首次识别技能时，逻辑偏移也要落在新节点的边界。 */
function atomicSelection(ranges: DecorationSet, start: number, end: number, backward: boolean) {
  let from = start
  let to = end
  ranges.between(start, end, (left, right) => {
    if (start === end && left < start && start < right) {
      from = to = start - left < right - start ? left : right
    } else {
      if (left < start && start < right) from = left
      if (left < end && end < right) to = right
    }
  })
  return backward ? { anchor: to, head: from } : { anchor: from, head: to }
}

function createComposer(area: HTMLTextAreaElement, host: HTMLElement, onSelection: () => void) {
  const options = new Compartment()
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  const nativeSelect = area.setSelectionRange.bind(area)
  const focused = document.activeElement === area
  let publishing = false
  let config = ''
  const initial = area.selectionStart
  const forward = (event: Event, copy: Event) => {
    if (event.target !== view.contentDOM && (event.target as Element)?.closest('[data-composer-reference]')) return false
    return !area.dispatchEvent(copy)
  }
  const view: EditorView = new EditorView({
    parent: host,
    state: EditorState.create({ doc: area.value, selection: { anchor: initial, head: area.selectionEnd }, extensions: [
      references, options.of([]), history(), EditorView.lineWrapping,
      EditorView.domEventHandlers({
        copy: (event) => forward(event, new ClipboardEvent('copy', event)),
        paste: (event) => forward(event, new ClipboardEvent('paste', event)),
        cut: (event) => forward(event, new ClipboardEvent('cut', event)),
        drop: (event) => forward(event, new DragEvent('drop', event)),
        focus: () => { area.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); return false },
        blur: (event) => { area.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: event.relatedTarget })); return false },
        compositionstart: (event) => forward(event, new CompositionEvent('compositionstart', event)),
        compositionend: (event) => forward(event, new CompositionEvent('compositionend', event)),
      }),
      keymap.of([...historyKeymap, ...standardKeymap]),
      EditorView.updateListener.of((update) => {
        if (publishing || (!update.docChanged && !update.selectionSet)) return
        const selection = update.state.selection.main
        if (update.docChanged) setValue.call(area, update.state.doc.toString())
        nativeSelect(selection.from, selection.to, selection.anchor > selection.head ? 'backward' : 'forward')
        if (update.docChanged) area.dispatchEvent(new InputEvent('input', {
          bubbles: true, isComposing: update.view.composing,
        }))
        onSelection()
      }),
    ] }),
  })
  // 原有附件、菜单和草稿恢复逻辑按纯文本偏移操作，由同一个编辑器落实选区。
  area.focus = () => view.focus()
  area.setSelectionRange = (start, end, direction) => {
    nativeSelect(start, end, direction)
    if (area.value !== view.state.doc.toString() || publishing) return
    const from = area.selectionStart
    const to = area.selectionEnd
    const selection = atomicSelection(view.state.field(references), from, to, direction === 'backward')
    if (Math.min(selection.anchor, selection.head) !== from || Math.max(selection.anchor, selection.head) !== to) {
      nativeSelect(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head), direction)
    }
    const current = view.state.selection.main
    if (selection.anchor !== current.anchor || selection.head !== current.head) view.dispatch({ selection, scrollIntoView: true })
  }
  if (focused) view.focus()
  area.parentElement!.dataset.atomicComposer = ''
  return {
    sync(source: HTMLElement | null) {
      const nextConfig = JSON.stringify([area.disabled, area.placeholder, area.getAttribute('aria-label'), area.enterKeyHint])
      const effects: StateEffect<unknown>[] = []
      if (nextConfig !== config) {
        config = nextConfig
        effects.push(options.reconfigure([EditorState.readOnly.of(area.disabled), EditorView.editable.of(!area.disabled),
          EditorView.contentAttributes.of({ 'aria-label': area.getAttribute('aria-label') ?? '', 'aria-multiline': 'true',
            'aria-disabled': String(area.disabled), spellcheck: 'false', enterkeyhint: area.enterKeyHint || 'enter' }),
          placeholder(area.placeholder)]))
      }
      // 拼音尚未上屏时不能把正在组合的字替换为节点；提交后再识别新标签。
      const ranges = area.parentElement?.hasAttribute('data-composing') ? view.state.field(references) : readReferences(source)
      const referencesChanged = !RangeSet.eq([view.state.field(references)], [ranges])
      if (referencesChanged) effects.push(setReferences.of(ranges))
      const value = area.value
      const changed = value !== view.state.doc.toString()
      if (!changed && !effects.length) return
      const selection = atomicSelection(ranges, area.selectionStart, area.selectionEnd, area.selectionDirection === 'backward')
      publishing = true
      try {
        view.dispatch({ effects, selection, ...(changed ? {
          changes: { from: 0, to: view.state.doc.length, insert: value },
          annotations: Transaction.addToHistory.of(false),
        } : {}) })
        const current = view.state.selection.main
        if (current.from !== area.selectionStart || current.to !== area.selectionEnd) {
          nativeSelect(current.from, current.to, current.anchor > current.head ? 'backward' : 'forward')
          onSelection()
        }
      } finally { publishing = false }
    },
    destroy() {
      delete (area as Partial<HTMLTextAreaElement>).focus
      delete (area as Partial<HTMLTextAreaElement>).setSelectionRange
      if (area.parentElement) delete area.parentElement.dataset.atomicComposer
      view.destroy()
    },
  }
}

export function useAtomicComposer(area: RefObject<HTMLTextAreaElement | null>, source: RefObject<HTMLDivElement | null>, onSelection?: () => void) {
  const selectionListener = useRef(onSelection)
  selectionListener.current = onSelection
  const host = useRef<HTMLDivElement>(null)
  const controller = useRef<ReturnType<typeof createComposer> | null>(null)
  useLayoutEffect(() => {
    if (!host.current || !area.current || !document.createRange().getClientRects) return
    const editor = createComposer(area.current, host.current, () => selectionListener.current?.())
    controller.current = editor
    return () => { controller.current = null; editor.destroy() }
  }, [area])
  useLayoutEffect(() => { controller.current?.sync(source.current) })
  return host
}
