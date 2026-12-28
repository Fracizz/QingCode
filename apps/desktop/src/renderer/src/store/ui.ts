import { create } from 'zustand'
import type { Project } from '../../../shared/backendApi'
import { clampSidebarWidth, parseLayoutPrefs, type ChatWidth, type LayoutPrefs } from '../lib/layout'
import { transitionLayout } from '../lib/viewTransition'

const LAYOUT_KEY = 'qn-layout'

export type ThreadListReveal = {
  targetId: string; projectId: string; threadKey: string | null; focusProject?: boolean
  /** 从终端标签定位：终端对话不是当前对话，按终端找对应的会话行或占位行。 */
  termId?: string
}

type UiState = LayoutPrefs & {
  /** "添加项目"目录选择器：侧栏与欢迎页都能打开，所以放全局。 */
  directoryPickerOpen: boolean
  /** 目录选择器要把项目加到哪个目标；为空时用当前活动目标。 */
  directoryPickerTarget: string | null
  threadListReveal: ThreadListReveal | null
  /** 项目菜单「创建项目组」的一次性请求，由 App 打开创建项目对话框的项目组模式。 */
  projectGroupRequest: { targetId: string; path: string } | null
  /** 从「我的设备」打开某台设备的一次性请求，由 App 连接并切换过去；addProject 表示接着选择项目目录。 */
  targetOpenRequest: { targetId: string; addProject: boolean; project?: Project } | null
  /** 侧栏收起再展开时沿用已经应用的最近更新顺序。 */
  recentProjectRecency: ReadonlyMap<string, number> | null
  setSidebarWidth: (width: number) => void
  toggleSidebar: () => void
  revealThreadList: (request: ThreadListReveal) => void
  finishThreadListReveal: (request: ThreadListReveal) => void
  setChatWidth: (width: ChatWidth) => void
  toggleTurnDelivery: () => void
  setComposerHeight: (key: 'composerHeight' | 'sideComposerHeight', height: number | null) => void
  openDirectoryPicker: (targetId?: string) => void
  closeDirectoryPicker: () => void
  requestProjectGroup: (targetId: string, path: string) => void
  requestTargetOpen: (targetId: string, addProject?: boolean) => void
  requestProjectOpen: (project: Project) => void
}

const readLayout = (): LayoutPrefs => {
  try {
    return parseLayoutPrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(LAYOUT_KEY))
  } catch {
    return parseLayoutPrefs(null)
  }
}

const saveLayout = ({ sidebarWidth, sidebarCollapsed, chatWidth, turnDeliveryCollapsed, composerHeight, sideComposerHeight }: LayoutPrefs): void => {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({
      sidebarWidth, sidebarCollapsed, chatWidth, turnDeliveryCollapsed, composerHeight, sideComposerHeight,
    }))
  } catch {
    // 存储不可用时只影响下次启动的布局记忆。
  }
}

export const useUi = create<UiState>((set, get) => ({
  ...readLayout(),
  directoryPickerOpen: false,
  directoryPickerTarget: null,
  threadListReveal: null,
  projectGroupRequest: null,
  targetOpenRequest: null,
  recentProjectRecency: null,

  setSidebarWidth: (width) => {
    const sidebarWidth = clampSidebarWidth(width, typeof window === 'undefined' ? undefined : window.innerWidth)
    set({ sidebarWidth })
    saveLayout(get())
  },

  toggleSidebar: () => transitionLayout('layout', () => {
    const sidebarCollapsed = !get().sidebarCollapsed
    set({ sidebarCollapsed, threadListReveal: null })
    saveLayout(get())
  }),

  revealThreadList: (threadListReveal) => {
    if (!get().sidebarCollapsed) {
      set({ threadListReveal })
      return
    }
    transitionLayout('layout', () => {
      set({ sidebarCollapsed: false, threadListReveal })
      saveLayout(get())
    })
  },

  finishThreadListReveal: (request) => {
    if (get().threadListReveal === request) set({ threadListReveal: null })
  },

  setComposerHeight: (key, height) => {
    set({ [key]: height })
    saveLayout(get())
  },

  setChatWidth: (chatWidth) => {
    set({ chatWidth })
    saveLayout(get())
  },

  toggleTurnDelivery: () => {
    set({ turnDeliveryCollapsed: !get().turnDeliveryCollapsed })
    saveLayout(get())
  },

  openDirectoryPicker: (targetId) => set({ directoryPickerOpen: true, directoryPickerTarget: targetId ?? null }),
  closeDirectoryPicker: () => set({ directoryPickerOpen: false, directoryPickerTarget: null }),
  requestProjectGroup: (targetId, path) => set({ projectGroupRequest: { targetId, path } }),
  requestTargetOpen: (targetId, addProject = false) => set({ targetOpenRequest: { targetId, addProject } }),
  requestProjectOpen: (project) => set({ targetOpenRequest: { targetId: project.targetId, addProject: false, project } }),
}))
