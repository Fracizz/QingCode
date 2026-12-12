import { describe, expect, it } from 'vitest'
import { fitRightPanelTabs, rightPanelTabsHost, TAB_WIDTH, tabLayoutWidth } from './rightPanelLayout'

const items = ['preview', 'explorer', 'search', 'git', 'run', 'schedule', 'files', 'sideChat']
  .map((id) => ({ id, checked: id === 'sideChat' }))
const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id)

describe('rightPanelTabsHost', () => {
  it('预览优先，其余放在最右的工具列或文件面板', () => {
    expect(rightPanelTabsHost({ preview: true, toolColumn: true, files: true })).toBe('preview')
    expect(rightPanelTabsHost({ preview: false, toolColumn: true, files: true })).toBe('tool')
    expect(rightPanelTabsHost({ preview: false, toolColumn: false, files: true })).toBe('files')
    // 只开侧聊时不显示标签条
    expect(rightPanelTabsHost({ preview: false, toolColumn: false, files: false })).toBeNull()
  })
})

describe('fitRightPanelTabs', () => {
  it('拖动时同一档宽度复用布局，跨档后保留更多菜单和标题的显示边界', () => {
    expect(tabLayoutWidth(600, items.length, false)).toBe(tabLayoutWidth(900, items.length, false))
    expect(tabLayoutWidth(181, items.length, true)).toBe(tabLayoutWidth(209, items.length, true))
    for (const width of [179.5, 180, 209, 210, 239, 240, 287.5, 288, 315]) {
      expect(fitRightPanelTabs(items, tabLayoutWidth(width, items.length, true))).toEqual(fitRightPanelTabs(items, width))
    }
  })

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
