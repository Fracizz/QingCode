import type { RightPanel } from '../../store/dock'

export type { RightPanel }

/** 当前显示面板标签条的位置；同一时间只在一处显示，避免并排面板各有一排重复入口。 */
export type RightPanelTabsHost = 'preview' | 'tool' | 'files' | 'sideChat'

export function rightPanelTabsHost(state: {
  preview: boolean
  toolColumn: boolean
  files: boolean
  sideChat: boolean
}): RightPanelTabsHost | null {
  // 预览独占右侧；对话视图里放在最右的一列上，依次是工具列、文件、侧聊。
  if (state.preview) return 'preview'
  if (state.toolColumn) return 'tool'
  if (state.files) return 'files'
  if (state.sideChat) return 'sideChat'
  return null
}

export const TAB_WIDTH = 30
const MORE_WIDTH = 30
const MIN_TITLE_WIDTH = 48

/**
 * 按可用宽度决定哪些标签直接显示：放得下就全部显示，标题只在还有余量时显示；
 * 放不下时从后往前收进「更多」，已打开的面板始终留在条上。
 */
export function fitRightPanelTabs<T extends { id: string; checked: boolean }>(items: readonly T[], width: number | null): {
  visible: T[]
  overflow: T[]
  showTitle: boolean
} {
  if (width == null || !Number.isFinite(width)) return { visible: [...items], overflow: [], showTitle: true }
  const all = items.length * TAB_WIDTH
  if (all <= width) return { visible: [...items], overflow: [], showTitle: width - all >= MIN_TITLE_WIDTH }
  let room = Math.floor((width - MORE_WIDTH) / TAB_WIDTH)
  const keep = new Set<string>()
  for (const item of items) {
    if (item.checked && room > 0) {
      keep.add(item.id)
      room--
    }
  }
  for (const item of items) {
    if (room <= 0) break
    if (keep.has(item.id)) continue
    keep.add(item.id)
    room--
  }
  return {
    visible: items.filter((item) => keep.has(item.id)),
    overflow: items.filter((item) => !keep.has(item.id)),
    showTitle: false,
  }
}
