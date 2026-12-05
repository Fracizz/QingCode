import { describe, expect, it } from 'vitest'
import { fitRightPanelTabs, rightPanelTabsHost, TAB_WIDTH } from './rightPanelLayout'

const items = ['preview', 'explorer', 'search', 'git', 'run', 'schedule', 'files', 'sideChat']
  .map((id) => ({ id, checked: id === 'sideChat' }))
const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id)

describe('rightPanelTabsHost', () => {
  it('预览优先，其余按最右一列放置', () => {
    expect(rightPanelTabsHost({ preview: true, toolColumn: true, files: true, sideChat: true })).toBe('preview')
    expect(rightPanelTabsHost({ preview: false, toolColumn: true, files: true, sideChat: true })).toBe('tool')
    expect(rightPanelTabsHost({ preview: false, toolColumn: false, files: true, sideChat: true })).toBe('files')
    expect(rightPanelTabsHost({ preview: false, toolColumn: false, files: false, sideChat: true })).toBe('sideChat')
    expect(rightPanelTabsHost({ preview: false, toolColumn: false, files: false, sideChat: false })).toBeNull()
  })
})

describe('fitRightPanelTabs', () => {
  it('宽度未知或足够时全部显示，余量够才显示标题', () => {
    expect(fitRightPanelTabs(items, null)).toMatchObject({ overflow: [], showTitle: true })
    expect(fitRightPanelTabs(items, items.length * TAB_WIDTH + 60)).toMatchObject({ overflow: [], showTitle: true })
    expect(fitRightPanelTabs(items, items.length * TAB_WIDTH + 10)).toMatchObject({ overflow: [], showTitle: false })
  })

  it('放不下时从后往前收进更多，已打开的面板保留', () => {
    const { visible, overflow, showTitle } = fitRightPanelTabs(items, TAB_WIDTH * 5)
    expect(showTitle).toBe(false)
    expect(ids(visible)).toEqual(['preview', 'explorer', 'search', 'sideChat'])
    expect(ids(overflow)).toEqual(['git', 'run', 'schedule', 'files'])
  })
})
