// 行号旁的 Git 改动标记。标记随编辑移动，差异由 CodeEditor 防抖重算后整体替换。

import { RangeSet, StateEffect, StateField, type Extension, type Text } from '@codemirror/state'
import { EditorView, gutter, GutterMarker } from '@codemirror/view'
import { t } from '@qn/codex-client'
import type { LineChange } from './lineChanges'
import { getEditorHooks } from './stateCache'

type MarkKind = 'added' | 'modified' | 'deleted' | 'deleted-after'

class ChangeMarker extends GutterMarker {
  constructor(readonly kind: MarkKind, readonly count: number) {
    super()
  }

  override eq(other: ChangeMarker): boolean {
    return this.kind === other.kind && this.count === other.count
  }

  override toDOM(): HTMLElement {
    const mark = document.createElement('div')
    mark.className = 'cm-qn-change'
    mark.dataset.kind = this.kind
    const { count } = this
    const label = this.kind === 'added' ? t('新增 {count} 行', { count })
      : this.kind === 'modified' ? t('修改 {count} 行', { count }) : t('删除 {count} 行', { count })
    mark.dataset.qnTip = t('{label}，点击查看差异', { label })
    return mark
  }
}

const setMarks = StateEffect.define<RangeSet<GutterMarker>>()

const marksField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(marks, transaction) {
    let next = marks.map(transaction.changes)
    for (const effect of transaction.effects) if (effect.is(setMarks)) next = effect.value
    return next
  },
})

function marksOf(changes: readonly LineChange[], doc: Text): RangeSet<GutterMarker> {
  return RangeSet.of(changes.flatMap((change) => {
    if (change.kind === 'deleted') {
      return new ChangeMarker(change.after ? 'deleted-after' : 'deleted', change.count).range(doc.line(change.line).from)
    }
    const marker = new ChangeMarker(change.kind, change.to - change.from + 1)
    return Array.from({ length: change.to - change.from + 1 }, (_, index) => marker.range(doc.line(change.from + index).from))
  }), true)
}

export function showLineChanges(view: EditorView, changes: readonly LineChange[]): void {
  if (changes.length === 0 && view.state.field(marksField).size === 0) return
  view.dispatch({ effects: setMarks.of(marksOf(changes, view.state.doc)) })
}

/** 列宽固定且始终占位，标记出现或消失时正文不移动。三种标记用实线、虚线和三角区分，不只靠颜色。 */
const changeGutterTheme = EditorView.theme({
  '.cm-qn-change-gutter': { width: '8px' },
  '.cm-qn-change-gutter .cm-gutterElement': { position: 'relative' },
  '.cm-qn-change': { position: 'absolute', inset: '0' },
  '.cm-qn-change::before': { content: '""', position: 'absolute', top: '0', bottom: '0', left: '3px', width: '3px' },
  '.cm-qn-change:hover::before': { left: '2px', width: '5px' },
  '.cm-qn-change[data-kind=added]::before': { backgroundColor: 'var(--color-qn-ok)' },
  '.cm-qn-change[data-kind=modified]::before': {
    backgroundImage: 'repeating-linear-gradient(to bottom, var(--color-qn-accent) 0 4px, transparent 4px 6px)',
  },
  '.cm-qn-change[data-kind^=deleted]::before': {
    width: '6px',
    height: '8px',
    left: '2px',
    backgroundColor: 'var(--color-qn-danger)',
    clipPath: 'polygon(0 0, 100% 50%, 0 100%)',
  },
  '.cm-qn-change[data-kind^=deleted]:hover::before': { width: '6px', backgroundColor: 'var(--color-qn-text)' },
  '.cm-qn-change[data-kind=deleted]::before': { top: '-4px', bottom: 'auto' },
  '.cm-qn-change[data-kind=deleted-after]::before': { top: 'auto', bottom: '-4px' },
  '@media (forced-colors: active)': {
    '.cm-qn-change::before': { forcedColorAdjust: 'none' },
  },
})

export function changeGutter(): Extension {
  return [
    marksField,
    changeGutterTheme,
    gutter({
      class: 'cm-qn-change-gutter',
      markers: (view) => view.state.field(marksField),
      // 没有标记的行也要有元素，当前行底色才能连到最左侧。
      renderEmptyElements: true,
      domEventHandlers: {
        click: (_view, _line, event) => {
          if (!(event.target as Element).closest('.cm-qn-change')) return false
          getEditorHooks().onShowChanges()
          return true
        },
      },
    }),
  ]
}
