import { describe, expect, it } from 'vitest'
import { mergeTerminalAttachments, terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'

describe('mergeTerminalAttachments', () => {
  it('新批次按输入顺序排在最前，识别图片与粘贴来源', () => {
    const first = mergeTerminalAttachments([], [{ path: '/p/a.txt' }], 1)
    const next = mergeTerminalAttachments(first, [
      { path: 'D:\\w\\.qingcode\\terminal-paste\\1\\clipboard.png', pasted: true },
      { path: '/p/b.JPG' },
    ], 2)
    expect(next.map((item) => [item.name, item.image, item.pasted, item.addedAt])).toEqual([
      ['clipboard.png', true, true, 2],
      ['b.JPG', true, false, 2],
      ['a.txt', false, false, 1],
    ])
  })

  it('同一路径只保留最新一次，并按上限截断', () => {
    const list = mergeTerminalAttachments([], [{ path: '/a.png' }, { path: '/b.png' }, { path: '/a.png' }], 1)
    expect(list.map((item) => item.path)).toEqual(['/a.png', '/b.png'])
    const again = mergeTerminalAttachments(list, [{ path: '/b.png' }, { path: '/c.png' }], 2, 2)
    expect(again.map((item) => item.path)).toEqual(['/b.png', '/c.png'])
  })
})

describe('useTerminalAttachments', () => {
  it('同一终端的不同会话分别管理图片，清空一边不影响另一边', () => {
    const one = terminalAttachmentKey('host', 'term', 'one')
    const two = terminalAttachmentKey('host', 'term', 'two')
    const store = useTerminalAttachments.getState()
    store.record(one, [{ path: '/one/image.png' }])
    store.record(two, [{ path: '/two/image.png' }])
    expect(useTerminalAttachments.getState().byTerminal[two]?.map((item) => item.path)).toEqual(['/two/image.png'])
    store.clear(two)
    expect(useTerminalAttachments.getState().byTerminal[one]?.map((item) => item.path)).toEqual(['/one/image.png'])
    store.clear(one)
  })

  it('按目标与终端分开记录，可移除与清空', () => {
    const one = terminalAttachmentKey('local', 't1')
    const two = terminalAttachmentKey('ssh-1', 't1')
    const store = useTerminalAttachments.getState()
    store.record(one, [{ path: '/x.png' }, { path: '/y.txt' }])
    store.record(two, [{ path: '/z.png' }])
    store.remove(one, '/x.png')
    expect(useTerminalAttachments.getState().byTerminal[one]?.map((item) => item.path)).toEqual(['/y.txt'])
    store.clear(one)
    expect(useTerminalAttachments.getState().byTerminal[one]).toBeUndefined()
    expect(useTerminalAttachments.getState().byTerminal[two]).toHaveLength(1)
  })
})
