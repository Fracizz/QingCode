import { t } from '@qn/codex-client'
import { create } from 'zustand'
import type { ProjectSourceScan } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { friendlyError } from '../lib/errors'

type ProjectSourcesState = {
  scan: ProjectSourceScan | null
  loading: boolean
  error: string | null
  dialogOpen: boolean
  load: () => Promise<void>
  open: () => void
  close: () => void
}

/** 本机 Codex 与 Cursor 用过的项目目录：首次使用引导和导入对话框共用一份扫描结果。 */
export const useProjectSources = create<ProjectSourcesState>((set, get) => ({
  scan: null,
  loading: false,
  error: null,
  dialogOpen: false,

  load: async () => {
    if (get().loading) return
    set({ loading: true, error: null })
    try {
      set({ scan: await call('projects.scanSources') ?? null, loading: false })
    } catch (err) {
      set({ loading: false, error: friendlyError(err, t('读取 Codex 和 Cursor 项目失败')) })
    }
  },

  // 每次打开都重新扫描，反映刚添加的项目和新用过的目录。
  open: () => {
    set({ dialogOpen: true, scan: null })
    void get().load()
  },

  close: () => set({ dialogOpen: false }),
}))
