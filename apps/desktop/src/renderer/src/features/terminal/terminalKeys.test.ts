import { describe, expect, it } from 'vitest'
import { isTerminalAgentForeground, terminalKeyAction, terminalNewlineSequence } from './terminalKeys'

const key = (k: string, modifiers: Partial<KeyboardEvent> = {}) => ({
  key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, ...modifiers,
})
const win = { mac: false, hasSelection: false, agentForeground: false }
const mac = { ...win, mac: true }

describe('终端快捷键', () => {
  it('Ctrl/⌘+Enter 总是换行，Shift+Enter 只在 Agent / TUI 前台换行', () => {
    expect(terminalKeyAction(key('Enter', { ctrlKey: true }), win)).toBe('newline')
    expect(terminalKeyAction(key('Enter', { metaKey: true }), mac)).toBe('newline')
    expect(terminalKeyAction(key('Enter', { shiftKey: true }), win)).toBeNull()
    expect(terminalKeyAction(key('Enter', { shiftKey: true }), { ...win, agentForeground: true })).toBe('newline')
    expect(terminalKeyAction(key('Enter', { ctrlKey: true, shiftKey: true }), win)).toBeNull()
    expect(terminalKeyAction(key('Enter', { ctrlKey: true, isComposing: true }), win)).toBeNull()
    expect(terminalKeyAction(key('Enter', { altKey: true, shiftKey: true }), { ...win, agentForeground: true })).toBeNull()
    expect(terminalKeyAction(key('Enter'), { ...win, agentForeground: true })).toBeNull()
  })

  it('有选区时 Ctrl+C 复制，否则交给程序中断；Ctrl+Shift+C 只复制', () => {
    expect(terminalKeyAction(key('c', { ctrlKey: true }), win)).toBeNull()
    expect(terminalKeyAction(key('c', { ctrlKey: true }), { ...win, hasSelection: true })).toBe('copy')
    expect(terminalKeyAction(key('C', { ctrlKey: true, shiftKey: true }), win)).toBe('copy')
    expect(terminalKeyAction(key('c', { metaKey: true }), { ...mac, hasSelection: true })).toBe('copy')
    expect(terminalKeyAction(key('c', { ctrlKey: true }), { ...mac, hasSelection: true })).toBeNull()
  })

  it('粘贴、查找与清屏', () => {
    expect(terminalKeyAction(key('v', { ctrlKey: true }), win)).toBe('paste')
    expect(terminalKeyAction(key('V', { ctrlKey: true, shiftKey: true }), win)).toBe('paste')
    expect(terminalKeyAction(key('Insert', { shiftKey: true }), win)).toBe('paste')
    expect(terminalKeyAction(key('Insert', { ctrlKey: true, shiftKey: true }), win)).toBeNull()
    expect(terminalKeyAction(key('v', { ctrlKey: true }), mac)).toBeNull()
    expect(terminalKeyAction(key('f', { ctrlKey: true }), win)).toBe('search')
    expect(terminalKeyAction(key('F', { ctrlKey: true, shiftKey: true }), win)).toBe('search')
    expect(terminalKeyAction(key('f', { metaKey: true }), mac)).toBe('search')
    expect(terminalKeyAction(key('f', { ctrlKey: true }), mac)).toBeNull()
    expect(terminalKeyAction(key('K', { ctrlKey: true, shiftKey: true }), win)).toBe('clear')
    expect(terminalKeyAction(key('k', { ctrlKey: true }), win)).toBeNull()
    expect(terminalKeyAction(key('a', { ctrlKey: true }), win)).toBeNull()
  })

  it('换行序列按 Agent 区分，普通终端发 LF', () => {
    expect(terminalNewlineSequence({ kind: 'claude' })).toBe('\x1b\r')
    expect(terminalNewlineSequence({ kind: 'codex' })).toBe('\x1b\r')
    expect(terminalNewlineSequence({ kind: 'pi' })).toBe('\x1b[13;2u')
    expect(terminalNewlineSequence(undefined)).toBe('\n')
  })

  it('普通终端按终端模式和标题识别手动运行的 Agent', () => {
    const shell = { alternateBuffer: false, mouseTracking: false, focusReporting: false, title: 'pwsh' }
    expect(isTerminalAgentForeground(shell)).toBe(false)
    expect(isTerminalAgentForeground({ ...shell, alternateBuffer: true })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, mouseTracking: true })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, focusReporting: true })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, title: '✳ Claude Code' })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, title: '⠋ working' })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, title: 'codex' })).toBe(true)
    expect(isTerminalAgentForeground({ ...shell, title: 'codexes' })).toBe(false)
  })
})
