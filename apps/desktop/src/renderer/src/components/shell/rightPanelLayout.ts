import type { RightPanel } from '../../store/dock'

export type { RightPanel }

/**
 * 当前显示面板标签条的位置；同一时间只在一处显示，避免并排面板各有一排重复入口。
 * 侧聊是对话而非工具面板，顶部只放自己的顶栏，不承载标签条。
 */
export type RightPanelTabsHost = 'preview' | 'tool' | 'files'

export function rightPanelTabsHost(state: {
  preview: boolean
  toolColumn: boolean
  files: boolean
}): RightPanelTabsHost | null {
  // 预览独占右侧；对话视图里放在最右的工具列或文件面板上。
  if (state.preview) return 'preview'
  if (state.toolColumn) return 'tool'
  if (state.files) return 'files'
  return null
}

export const TAB_WIDTH = 30
const MORE_WIDTH = 30
const MIN_TITLE_WIDTH = 48

/** 只在能放下的标签数或标题可见性变化时更新标签条。 */
export function tabLayoutWidth(width: number, count: number, hasTitle: boolean): number | null {
  const all = count * TAB_WIDTH
  if (width >= all + (hasTitle ? MIN_TITLE_WIDTH : 0)) return null
  if (width >= all) return all
  return Math.floor(width / TAB_WIDTH) * TAB_WIDTH
}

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
