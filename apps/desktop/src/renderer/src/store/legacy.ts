import { t } from '@qn/codex-client'
import { create } from 'zustand'
import type { LegacyDetectResult, LegacyImportResult } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { friendlyError } from '../lib/errors'
import { isWebWorkbench } from '../lib/webWorkbench'
import { useProjects } from './projects'
import { useTargets } from './targets'

// 导入完成和「不再提示」共用一个标记，沿用已发布版本的键名，忽略过的用户升级后不会再看到。
const HANDLED_KEY = 'qn-legacy-banner-dismissed'

type LegacyState = {
  /** 本机检测到且尚未处理的旧版数据，没有时为 null，界面不出现任何入口。 */
  detect: LegacyDetectResult | null
  dialogOpen: boolean
  includeSecrets: boolean
  busy: boolean
  error: string | null
  result: LegacyImportResult | null
  detectNow: () => Promise<void>
  open: () => void
  close: () => void
  dismiss: () => void
  setIncludeSecrets: (value: boolean) => void
  runImport: () => Promise<void>
}

const readHandled = (): boolean => {
  try {
    return localStorage.getItem(HANDLED_KEY) === '1'
  } catch {
    return false
  }
}

const saveHandled = (): void => {
  try {
    localStorage.setItem(HANDLED_KEY, '1')
  } catch {
    // 隐私模式下 localStorage 不可用，仅本次会话内隐藏。
  }
}

export const useLegacy = create<LegacyState>((set, get) => ({
  detect: null,
  dialogOpen: false,
  includeSecrets: false,
  busy: false,
  error: null,
  result: null,

  detectNow: async () => {
    // 旧版数据只能在电脑上导入，处理过后不再读取旧数据库。
    if (isWebWorkbench() || readHandled()) return
    try {
      const detect = await call('legacy.detect', {})
      const { connections, localProjects, sshProjects } = detect.counts
      set({ detect: detect.found && connections + localProjects + sshProjects > 0 ? detect : null })
    } catch {
      // 后台检测失败不打扰用户，下次启动再试。
    }
  },

  open: () => set({ dialogOpen: true, result: null, error: null }),

  close: () => set({ dialogOpen: false }),

  dismiss: () => {
    saveHandled()
    set({ detect: null })
  },

  setIncludeSecrets: (includeSecrets) => set({ includeSecrets }),

  runImport: async () => {
    const { busy, detect, includeSecrets } = get()
    if (busy || !detect) return
    set({ busy: true, error: null, result: null })
    try {
      const result = await call('legacy.import', { path: detect.path, includeSecrets })
      // 有密码未能导入时旧数据仍保留，提示也保留，方便重试。
      const done = result.sourceCleanup !== 'retained'
      if (done) saveHandled()
      set({ result, busy: false, ...(done ? { detect: null } : {}) })
      await useTargets.getState().load()
      await useProjects.getState().reloadAll()
    } catch (err) {
      set({ busy: false, error: friendlyError(err, t('导入旧版数据失败')) })
    }
  },
}))
