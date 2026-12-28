import { describe, expect, it } from 'vitest'
import type { BrowserPreviewSelection } from '../../../../shared/browserPreview'
import { annotationKeyAction, maxPhoneWidth, phonePreset, previewMarkers, upsertPreviewNote, type PreviewNote } from './previewModel'

it('竖屏比例以宽度换算整数高度，从大尺寸切回预设时高度不超限', () => {
  expect(phonePreset('19.5:9', 390)).toEqual({ ratio: '19.5:9', width: 390, height: 845 })
  expect(phonePreset('16:9', 390).height).toBe(693)
  expect(phonePreset('16:9', 4096)).toEqual({ ratio: '16:9', width: 2304, height: 4096 })
  expect(maxPhoneWidth('custom')).toBe(4096)
})

const key = (init: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) =>
  ({ key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init })

describe('批注输入框回车', () => {
  it('发送键收起当前处，备用发送键全部提交，其余按设置换行', () => {
    expect(annotationKeyAction(key({}), 'enter', false)).toBe('confirm')
    expect(annotationKeyAction(key({ ctrlKey: true }), 'enter', false)).toBe('submitAll')
    expect(annotationKeyAction(key({ metaKey: true }), 'enter', false)).toBe('submitAll')
    expect(annotationKeyAction(key({ shiftKey: true }), 'enter', false)).toBeNull()
    expect(annotationKeyAction(key({}), 'ctrlEnter', false)).toBeNull()
    expect(annotationKeyAction(key({ ctrlKey: true }), 'ctrlEnter', false)).toBe('confirm')
    expect(annotationKeyAction(key({ metaKey: true }), 'ctrlEnter', false)).toBe('confirm')
    expect(annotationKeyAction(key({ ctrlKey: true, shiftKey: true }), 'ctrlEnter', false)).toBe('submitAll')
    expect(annotationKeyAction(key({}), 'ctrlEnterNewline', false)).toBe('confirm')
    expect(annotationKeyAction(key({ ctrlKey: true }), 'ctrlEnterNewline', false)).toBe('newline')
    expect(annotationKeyAction(key({ ctrlKey: true, shiftKey: true }), 'ctrlEnterNewline', false)).toBe('submitAll')
  })

  it('输入法组字、Alt 组合和其他按键不处理', () => {
    expect(annotationKeyAction(key({}), 'enter', true)).toBeNull()
    expect(annotationKeyAction(key({ altKey: true }), 'enter', false)).toBeNull()
    expect(annotationKeyAction(key({ key: 'a' }), 'enter', false)).toBeNull()
  })
})

const pick = (selector: string, page = 'http://localhost:5173/settings'): Pick<PreviewNote, 'selection' | 'url'> => ({
  selection: { url: page, selector, text: '', tag: 'div', width: 10, height: 10, styles: {} } satisfies BrowserPreviewSelection,
  url: new URL(page),
})

describe('多处批注列表', () => {
  it('追加新元素、同页同元素去重、重选时保留意见', () => {
    let id = 0
    const create = () => `n${++id}`
    let state = upsertPreviewNote([], pick('#a'), null, create)
    state = upsertPreviewNote(state.notes, pick('#b'), null, create)
    expect(state).toMatchObject({ id: 'n2', notes: [{ id: 'n1' }, { id: 'n2' }] })
    const notes = state.notes.map((note) => ({ ...note, comment: `改 ${note.id}`, includeScreenshot: false }))
    expect(upsertPreviewNote(notes, pick('#a'), null, create)).toMatchObject({ id: 'n1', notes: { length: 2 } })
    // 不同页面的同一选择器算作新的一处。
    expect(upsertPreviewNote(notes, pick('#a', 'http://localhost:5173/other'), null, create).notes).toHaveLength(3)
    const replaced = upsertPreviewNote(notes, pick('#c'), 'n2', create)
    expect(replaced.id).toBe('n2')
    expect(replaced.notes[1]).toMatchObject({ comment: '改 n2', includeScreenshot: true, selection: { selector: '#c' } })
  })

  it('只标出当前页面的批注，编号沿用列表序号', () => {
    const notes = [pick('#a'), pick('#b', 'http://localhost:5173/other'), pick('#c')]
      .map((item, index) => ({ ...item, id: String(index), comment: '', includeScreenshot: true }))
    expect(previewMarkers(notes, 'http://localhost:5173/settings?tab=1#top')).toEqual([
      { selector: '#a', label: '1' }, { selector: '#c', label: '3' },
    ])
    expect(previewMarkers(notes, '')).toEqual([])
  })
})
