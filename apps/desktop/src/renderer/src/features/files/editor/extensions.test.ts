// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { expect, it } from 'vitest'
import { createEditorState, readOnlyExtension } from './extensions'
import { readOnlyCompartment } from './stateCache'

it.each([
  ['README.md', 'true'],
  ['D:\\docs\\NOTES.TXT', 'true'],
  ['src/index.ts', 'false'],
  ['app.log', 'false'],
] as const)('仅在可编辑的文档中检查拼写（%s）', (path, editableSpellcheck) => {
  const view = new EditorView({ state: createEditorState('Example text', true, path), parent: document.body })
  const spellcheck = () => view.contentDOM.getAttribute('spellcheck')
  const setReadOnly = (readOnly: boolean) => {
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)) })
  }

  try {
    expect(spellcheck()).toBe('false')
    setReadOnly(false)
    expect(spellcheck()).toBe(editableSpellcheck)
    setReadOnly(true)
    expect(spellcheck()).toBe('false')
  } finally {
    view.destroy()
  }
})
