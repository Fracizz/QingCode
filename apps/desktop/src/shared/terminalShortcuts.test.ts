// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  TERMINAL_KEY_LIMIT,
  canonicalizeTerminalShortcut,
  defaultTerminalShortcutBar,
  fitTerminalKeyCount,
  isAllowedTerminalShortcut,
  isReservedTerminalShortcut,
  newTerminalKeyId,
  normalizeTerminalCustomKey,
  removeTerminalKey,
  sanitizeTerminalShortcutBar,
  terminalKeyDetail,
  terminalKeyForShortcut,
  terminalKeyLabel,
  terminalKeysForMobile,
  terminalShortcutConflict,
  terminalShortcutFromEvent,
  terminalShortcutsField,
  toggleTerminalKeyHidden,
  upsertTerminalKey,
  type TerminalCustomKey,
  type TerminalShortcutBar,
} from './terminalShortcuts'

const key = (fields: Partial<TerminalCustomKey> = {}): TerminalCustomKey => ({
  id: 'a', name: '压缩', text: '/compact', enter: true, shortcut: 'Ctrl+Alt+1', ...fields,
})
const bar = (keys: TerminalCustomKey[] = [key()]): TerminalShortcutBar => ({ keys, hidden: [], collapsed: false })
const event = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)

describe('组合键规范化', () => {
  it('统一别名与修饰键顺序，反引号和 F1–F12 保持可读', () => {
    expect(canonicalizeTerminalShortcut('Alt+Ctrl+1')).toBe('Ctrl+Alt+1')
    expect(canonicalizeTerminalShortcut('Cmd+Shift+P')).toBe('Shift+Meta+P')
    expect(canonicalizeTerminalShortcut('Win+Alt+1')).toBe('Alt+Meta+1')
    expect(canonicalizeTerminalShortcut('Ctrl+`')).toBe('Ctrl+`')
    expect(canonicalizeTerminalShortcut('f1')).toBe('F1')
    expect(canonicalizeTerminalShortcut('  ')).toBe('')
  })

  it('组合键必须含 Ctrl/Alt/Meta 或单独使用 F1–F12', () => {
    expect(isAllowedTerminalShortcut('Ctrl+Alt+1')).toBe(true)
    expect(isAllowedTerminalShortcut('F12')).toBe(true)
    expect(isAllowedTerminalShortcut('Alt+Left')).toBe(true)
    expect(isAllowedTerminalShortcut('Shift+A')).toBe(false)
    expect(isAllowedTerminalShortcut('A')).toBe(false)
    expect(isAllowedTerminalShortcut('Ctrl+Alt')).toBe(false)
    expect(isReservedTerminalShortcut('Ctrl+Shift+C')).toBe(true)
    expect(isReservedTerminalShortcut('Ctrl+`')).toBe(true)
    expect(isReservedTerminalShortcut('Ctrl+Alt+1')).toBe(false)
  })

  it('按物理键码读取事件，忽略普通按键与输入法组合', () => {
    expect(terminalShortcutFromEvent(event({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true }))).toBe('Ctrl+Alt+1')
    expect(terminalShortcutFromEvent(event({ key: '&', code: 'Digit1', ctrlKey: true, altKey: true }))).toBe('Ctrl+Alt+1')
    expect(terminalShortcutFromEvent(event({ key: '`', code: 'Backquote', ctrlKey: true }))).toBe('Ctrl+`')
    expect(terminalShortcutFromEvent(event({ key: 'F1', code: 'F1' }))).toBe('F1')
    expect(terminalShortcutFromEvent(event({ key: 'a', code: 'KeyA' }))).toBeNull()
    expect(terminalShortcutFromEvent(event({ key: '1', code: 'Digit1', shiftKey: true }))).toBeNull()
    expect(terminalShortcutFromEvent(event({ key: '1', code: 'Digit1', ctrlKey: true, isComposing: true }))).toBeNull()
    expect(terminalShortcutFromEvent(event({ key: 'Shift', code: 'ShiftLeft' }))).toBeNull()
  })
})

describe('自定义键校验', () => {
  it('裁剪名称、保留文本首尾空格、缺省发送后回车，并丢弃保留组合键', () => {
    expect(normalizeTerminalCustomKey({
      id: 'a', name: '  压缩  ', text: 'git status ', enter: false, shortcut: 'Alt+Ctrl+1',
    })).toEqual({ id: 'a', name: '压缩', text: 'git status ', enter: false, shortcut: 'Ctrl+Alt+1' })
    expect(normalizeTerminalCustomKey({ id: 'a', text: 'ls' })).toEqual({
      id: 'a', name: '', text: 'ls', enter: true, shortcut: '',
    })
    expect(normalizeTerminalCustomKey({ id: 'a', text: 'ls', shortcut: 'Ctrl+C' })?.shortcut).toBe('')
  })

  it('空文本、多行文本、控制字符、过长文本和非法 id 整条丢弃', () => {
    for (const raw of [
      { id: 'a', text: '   ' },
      { id: 'a', text: 'a\nb' },
      { id: 'a', text: 'a\u0000b' },
      { id: 'a', text: 'x'.repeat(201) },
      { id: 'bad id', text: 'ls' },
      { id: 'a' },
      'ls',
    ]) expect(normalizeTerminalCustomKey(raw)).toBeNull()
  })

  it('按钮文字与说明不显示组合键', () => {
    expect(terminalKeyLabel(key())).toBe('压缩')
    expect(terminalKeyLabel(key({ name: '' }))).toBe('/compact')
    expect(terminalKeyDetail(key())).toBe('/compact ↵')
    expect(terminalKeyDetail(key({ enter: false }))).toBe('/compact')
  })

  it('检查保留组合和同栏其他键的冲突，编辑自身不算冲突', () => {
    const custom = bar([key(), key({ id: 'b', name: '', text: 'git status', enter: false, shortcut: 'F2' })])
    expect(terminalShortcutConflict(custom, 'a', 'Alt+Ctrl+1')).toBeNull()
    expect(terminalShortcutConflict(custom, 'c', 'Alt+Ctrl+1')).toMatchObject({ kind: 'custom', key: { id: 'a' } })
    expect(terminalShortcutConflict(custom, 'c', 'Ctrl+Shift+C')).toEqual({ kind: 'terminal' })
    expect(terminalShortcutConflict(custom, 'c', 'Ctrl+`')).toEqual({ kind: 'terminal' })
    expect(terminalShortcutConflict(custom, 'c', '')).toBeNull()
    expect(terminalKeyForShortcut(custom, 'Alt+Ctrl+1')?.id).toBe('a')
    expect(terminalKeyForShortcut(custom, null)).toBeNull()
  })
})

describe('快捷键栏配置', () => {
  it('默认空栏，坏数据丢弃、重复 id 与组合键去重，隐藏项只认存在的 id', () => {
    expect(defaultTerminalShortcutBar()).toEqual({ keys: [], hidden: [], collapsed: false })
    expect(sanitizeTerminalShortcutBar(null)).toEqual(defaultTerminalShortcutBar())
    const many = Array.from({ length: TERMINAL_KEY_LIMIT }, (_, index) =>
      key({ id: `k${index}`, text: `cmd${index}`, shortcut: '' }))
    const result = sanitizeTerminalShortcutBar({
      keys: [key(), key({ id: 'a', text: 'dup' }), { id: 'bad', text: 'a\nb' },
        key({ id: 'b', name: '', text: 'ls', enter: false, shortcut: 'Ctrl+Alt+1' }), ...many],
      hidden: ['a', 'missing', 'a'], collapsed: true, extra: 1,
    })
    expect(result.keys).toHaveLength(TERMINAL_KEY_LIMIT)
    expect(result.keys[0]).toEqual(key())
    expect(result.keys[1]?.shortcut).toBe('')
    expect(result.hidden).toEqual(['a'])
    expect(result.collapsed).toBe(true)
    expect(result).not.toHaveProperty('extra')
  })

  it('默认空栏不落盘，仅收起状态仍写入；手机只拿名称、文本与回车设置', () => {
    const custom = bar([key(), key({ id: 'b', name: '', text: 'git status', enter: false, shortcut: '' })])
    expect(terminalShortcutsField(defaultTerminalShortcutBar())).toEqual({})
    expect(terminalShortcutsField({ ...defaultTerminalShortcutBar(), collapsed: true })).toEqual({
      terminalShortcuts: { keys: [], hidden: [], collapsed: true },
    })
    expect(terminalKeysForMobile(custom)).toEqual([
      { name: '压缩', text: '/compact', enter: true },
      { name: '', text: 'git status', enter: false },
    ])
    expect(terminalKeysForMobile(undefined)).toEqual([])
    expect(JSON.stringify(terminalKeysForMobile(custom))).not.toContain('shortcut')
  })

  it('添加、修改、删除、隐藏与数量上限都不改动原对象', () => {
    const empty = defaultTerminalShortcutBar()
    expect(upsertTerminalKey(empty, key())).toEqual(bar())
    expect(upsertTerminalKey(empty, { id: 'a', text: 'a\nb' })).toBe(empty)
    expect(empty.keys).toEqual([])
    const full = bar(Array.from({ length: TERMINAL_KEY_LIMIT }, (_, index) =>
      key({ id: `k${index}`, text: `cmd${index}`, shortcut: '' })))
    expect(upsertTerminalKey(full, key({ id: 'new' }))).toBe(full)
    const original = bar()
    expect(removeTerminalKey(original, 'missing')).toBe(original)
    expect(removeTerminalKey(original, 'a')).toEqual(bar([]))
    expect(toggleTerminalKeyHidden(original, 'missing')).toBe(original)
    expect(toggleTerminalKeyHidden(original, 'a').hidden).toEqual(['a'])
    expect(toggleTerminalKeyHidden({ ...original, hidden: ['a'] }, 'a').hidden).toEqual([])
    expect(newTerminalKeyId(original, () => 0)).toMatch(/^k[0-9a-z]{6}$/)
  })

  it('按宽度与间距计算栏内能放下几个键', () => {
    expect(fitTerminalKeyCount([30, 30, 30], 64, 4)).toBe(2)
    expect(fitTerminalKeyCount([30, 30], 64, 4)).toBe(2)
    expect(fitTerminalKeyCount([], 100, 4)).toBe(0)
    expect(fitTerminalKeyCount([0, 0], 0, 4)).toBe(2)
    expect(fitTerminalKeyCount([10], 0, 4)).toBe(0)
    expect(fitTerminalKeyCount([10], Number.NaN, -1)).toBe(0)
  })
})
