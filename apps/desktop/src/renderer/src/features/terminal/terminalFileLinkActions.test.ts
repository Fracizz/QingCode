import { describe, expect, it } from 'vitest'
import { terminalFileLinkActions, terminalFileLinkGesture } from './terminalFileLinkActions'

const click = (init: Partial<MouseEvent> = {}) =>
  ({ button: 0, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, clientX: 10, clientY: 10, ...init }) as MouseEvent

describe('terminalFileLinkGesture', () => {
  it('单击弹卡片，Ctrl+单击打开，Shift+Ctrl+单击交给默认程序', () => {
    expect(terminalFileLinkGesture(click(), false)).toBe('menu')
    expect(terminalFileLinkGesture(click({ ctrlKey: true }), false)).toBe('open')
    expect(terminalFileLinkGesture(click({ ctrlKey: true, shiftKey: true }), false)).toBe('system')
  })

  it('macOS 用 ⌘，Ctrl+单击（系统右键）与其他组合不处理', () => {
    expect(terminalFileLinkGesture(click({ metaKey: true }), true)).toBe('open')
    expect(terminalFileLinkGesture(click({ metaKey: true, shiftKey: true }), true)).toBe('system')
    expect(terminalFileLinkGesture(click({ ctrlKey: true }), true)).toBeNull()
    expect(terminalFileLinkGesture(click({ shiftKey: true }), false)).toBeNull()
    expect(terminalFileLinkGesture(click({ altKey: true, ctrlKey: true }), false)).toBeNull()
    expect(terminalFileLinkGesture(click({ button: 1 }), false)).toBeNull()
  })

  it('按下后拖动超过几像素视为拖选，不弹卡片；修饰键单击不受影响', () => {
    expect(terminalFileLinkGesture(click(), false, { x: 12, y: 12 })).toBe('menu')
    expect(terminalFileLinkGesture(click(), false, { x: 30, y: 10 })).toBeNull()
    expect(terminalFileLinkGesture(click({ ctrlKey: true }), false, { x: 30, y: 10 })).toBe('open')
  })
})

describe('terminalFileLinkActions', () => {
  it('本机普通文件：打开、默认程序、在文件管理器中显示', () => {
    expect(terminalFileLinkActions({ path: 'C:\\work\\a.ts' }, { local: true, browserPreview: true }))
      .toEqual(['open', 'system', 'reveal'])
  })

  it('远程 HTML：应用内预览、下载后打开、网页预览运行', () => {
    expect(terminalFileLinkActions({ path: '/tmp/preview.html' }, { local: false, browserPreview: true }))
      .toEqual(['preview', 'download', 'run'])
    expect(terminalFileLinkActions({ path: '/tmp/preview.HTM' }, { local: false, browserPreview: false }))
      .toEqual(['preview', 'download'])
  })

  it('带行号的 HTML 按源码打开', () => {
    expect(terminalFileLinkActions({ path: '/tmp/a.html', line: 3 }, { local: true, browserPreview: true }))
      .toEqual(['open', 'system', 'reveal'])
  })
})
