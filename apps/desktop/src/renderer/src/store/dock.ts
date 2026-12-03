import { create } from 'zustand'
import { transitionLayout } from '../lib/viewTransition'

// 右侧工作区停靠栏：工具列（资源管理器 / 搜索 / Git）+ 文件查看面板（features/files 自管 open）。

export type DockTool = 'explorer' | 'search' | 'git' | 'run' | 'schedule'
/** schedules 是主区的定时任务集中管理页，不显示右侧停靠栏。 */
export type DockView = 'chat' | 'files' | 'preview' | 'schedules'

export type DockPrefs = {
  tool: DockTool | null
  /** 文件面板宽度 */
  filesWidth: number
  /** 工具列宽度 */
  toolWidth: number
  /** 浏览器面板宽度，null 表示随工作区取默认宽度 */
  previewWidth: number | null
}

const KEY = 'qn-dock'
export const FILES_MIN = 320
export const FILES_MAX = 1400
export const TOOL_MIN = 200
export const DEFAULT_DOCK: DockPrefs = { tool: null, filesWidth: 560, toolWidth: 280, previewWidth: null }

const clamp = <T extends number | null>(value: unknown, fallback: T, min: number, max = Infinity): number | T =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback

export function toolPanelLayout(preferredWidth: number, availableWidth: number) {
  const max = Math.max(0, Math.floor(availableWidth * 2 / 3))
  const min = Math.min(TOOL_MIN, max)
  return { min, max, width: Math.min(max, Math.max(min, preferredWidth)) }
}

export function parseDockPrefs(raw: string | null | undefined): DockPrefs {
  if (!raw) return DEFAULT_DOCK
  try {
    const x = JSON.parse(raw) as Record<string, unknown>
    const tool = x.tool === 'explorer' || x.tool === 'search' || x.tool === 'git' || x.tool === 'run' || x.tool === 'schedule' ? x.tool : null
    return {
      tool,
      filesWidth: clamp(x.filesWidth, DEFAULT_DOCK.filesWidth, FILES_MIN, FILES_MAX),
      toolWidth: clamp(x.toolWidth, DEFAULT_DOCK.toolWidth, TOOL_MIN),
      previewWidth: clamp(x.previewWidth, null, TOOL_MIN),
    }
  } catch {
    return DEFAULT_DOCK
  }
}

type DockState = DockPrefs & {
  view: DockView | null
  fileTool: 'explorer' | 'search'
  /** 工具列显示「选择面板」页。只是临时状态，不写入存储，也不计入右侧布局记忆。 */
  picker: boolean
  setView: (view: DockView) => void
  toggleView: (view: DockView) => void
  /** 再次点击当前工具即收起 */
  toggleTool: (tool: DockTool) => void
  showTool: (tool: DockTool) => void
  /** 收起工具列，选择页一并关闭 */
  hideTool: () => void
  /** 以工具列宽度展开选择页 */
  showPicker: () => void
  hidePicker: () => void
  setFilesWidth: (width: number) => void
  setToolWidth: (width: number) => void
  setPreviewWidth: (width: number | null) => void
}

const read = (): DockPrefs => {
  try {
    return parseDockPrefs(localStorage.getItem(KEY))
  } catch {
    return DEFAULT_DOCK
  }
}

const persist = (prefs: DockPrefs): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    // 存储不可用时只影响下次启动的布局。
  }
}

export const useDock = create<DockState>((set, get) => {
  let pendingTool: Pick<DockPrefs, 'tool'> | undefined
  const requestedTool = () => pendingTool ? pendingTool.tool : get().tool
  const update = (patch: Partial<DockPrefs & { view: DockView; picker: boolean }>): void => {
    set(patch)
    const { tool, filesWidth, toolWidth, previewWidth } = get()
    persist({ tool, filesWidth, toolWidth, previewWidth })
  }
  const setTool = (tool: DockTool | null): void => {
    const { picker } = get()
    if (tool === requestedTool() && !picker) return
    // 截图后的更新是异步的，较早的点击不能覆盖刚选中的工具。
    pendingTool = undefined
    const { view, tool: currentTool } = get()
    if (tool === currentTool && !picker) return
    // 工具互换或从选择页选中工具时宽度相同，直接更新内容即可。
    if (view !== 'chat' || (tool && (currentTool || picker))) {
      update({ tool, picker: false })
      return
    }
    const change = { tool }
    pendingTool = change
    transitionLayout('dock', () => {
      if (pendingTool !== change) return
      pendingTool = undefined
      update({ tool, picker: false })
    })
  }
  return {
    ...read(),
    view: 'chat',
    fileTool: 'explorer',
    picker: false,
    // 离开对话视图时关闭选择页，回到对话时不会再冒出来。
    setView: (view) => set(view === 'chat' ? { view } : { view, picker: false }),
    toggleView: (view) => set((state) => ({ view: state.view === view ? null : view, picker: false })),
    toggleTool: (tool) => {
      const { view } = get()
      if (view === 'files' && (tool === 'explorer' || tool === 'search')) {
        set({ fileTool: tool })
        return
      }
      if (view === 'chat') {
        setTool(requestedTool() === tool ? null : tool)
      } else {
        pendingTool = undefined
        transitionLayout('view', () => update({ view: 'chat', tool, picker: false }))
      }
    },
    showTool: setTool,
    hideTool: () => setTool(null),
    showPicker: () => {
      pendingTool = undefined
      update({ tool: null, picker: true })
    },
    hidePicker: () => set({ picker: false }),
    setFilesWidth: (width) => update({ filesWidth: clamp(width, DEFAULT_DOCK.filesWidth, FILES_MIN, FILES_MAX) }),
    setToolWidth: (width) => update({ toolWidth: clamp(width, DEFAULT_DOCK.toolWidth, TOOL_MIN) }),
    setPreviewWidth: (width) => update({ previewWidth: clamp(width, null, TOOL_MIN) }),
  }
})
