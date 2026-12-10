import { expect, it } from 'vitest'
import type { TerminalShortcutBar } from '../../../../shared/terminalShortcuts'
import { filterTerminalKeys, neighborAfterRemoval, reorderTerminalKeys, sameTerminalKeyDraft, terminalKeyDraft } from './terminalShortcutManagerModel'

const bar: TerminalShortcutBar = {
  keys: [
    { id: 'a', name: '新对话', text: '/new', enter: true, shortcut: 'Ctrl+Alt+1' },
    { id: 'b', name: '', text: '/model sonnet', enter: true, shortcut: '' },
    { id: 'c', name: '压缩', text: '/compact', enter: false, shortcut: 'F5' },
  ],
  hidden: [],
  collapsed: false,
}
const ids = (next: TerminalShortcutBar) => next.keys.map((key) => key.id)

it('排序把键移到目标前后，原位不动时返回原对象', () => {
  expect(ids(reorderTerminalKeys(bar, 'a', { id: 'c', after: true }))).toEqual(['b', 'c', 'a'])
  expect(ids(reorderTerminalKeys(bar, 'c', { id: 'a', after: false }))).toEqual(['c', 'a', 'b'])
  expect(reorderTerminalKeys(bar, 'a', { id: 'b', after: false })).toBe(bar)
  expect(reorderTerminalKeys(bar, 'x', { id: 'b', after: false })).toBe(bar)
})

it('按名称、文本和组合键过滤，忽略大小写与空格写法', () => {
  expect(filterTerminalKeys(bar.keys, '  ')).toBe(bar.keys)
  expect(filterTerminalKeys(bar.keys, '对话').map((key) => key.id)).toEqual(['a'])
  expect(filterTerminalKeys(bar.keys, 'SONNET').map((key) => key.id)).toEqual(['b'])
  expect(filterTerminalKeys(bar.keys, 'ctrl alt 1').map((key) => key.id)).toEqual(['a'])
  expect(filterTerminalKeys(bar.keys, 'f5').map((key) => key.id)).toEqual(['c'])
  expect(filterTerminalKeys(bar.keys, 'zzz')).toEqual([])
})

it('删除后优先选下一项，末项选上一项，只剩一项时为空', () => {
  expect(neighborAfterRemoval(bar.keys, 'a')).toBe('b')
  expect(neighborAfterRemoval(bar.keys, 'c')).toBe('b')
  expect(neighborAfterRemoval(bar.keys.slice(0, 1), 'a')).toBeNull()
  expect(neighborAfterRemoval(bar.keys, 'x')).toBeNull()
})

it('草稿比较只看可编辑字段', () => {
  expect(sameTerminalKeyDraft(terminalKeyDraft(bar.keys[0]), { name: '新对话', text: '/new', enter: true, shortcut: 'Ctrl+Alt+1' })).toBe(true)
  expect(sameTerminalKeyDraft(terminalKeyDraft(undefined), { name: '', text: '', enter: false, shortcut: '' })).toBe(false)
})
