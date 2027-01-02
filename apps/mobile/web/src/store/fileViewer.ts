import { expandHomePath, isHomePath, isPdfPath, isHtmlPath, completeHtmlRead, completeTextRead, HTML_READ_CHUNK_BYTES, projectPathKey, t, type MobileServerCall } from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { isImagePath, type FileLocation } from '../fileLinks'
import type { AppState } from '../store'
import type { Project } from '../types'
import { appendRead, nextOffset, parseFsRead, PROJECT_PREVIEW_MAX_BYTES, READ_CHUNK_BYTES, viewerError, type FsReadView } from '../viewer'

/** 终端可以从工作台直接打开，后台对话选中的目标不一定是当前终端的目标。 */
type TerminalSource = { targetId: string; cwd: string }
type FileSource = TerminalSource | { project: Project }

/** 只读查看页：文件（fs.read）或改动卡片自带的差异。手机版不提供 Git 差异。 */
export type ViewerState = {
  mode: 'file' | 'diff'
  terminal?: TerminalSource
  project?: Project
  targetId: string
  path: string
  cwd: string
  line: number | null
  /** 引用该网页的回复，续读时沿用，保证读到同一份内容。 */
  reply?: FileLocation['reply']
  view?: 'preview' | 'source'
  loading: boolean
  loadingMore: boolean
  error: string | null
  file: FsReadView | null
  diff: string | null
  diffSource: 'card' | null
  diffTruncated: boolean
  notice: string | null
}

export type DiffRequest = { path: string; diff?: string | null }

export type FileViewerActions = {
  openFile: (location: FileLocation, source?: FileSource) => Promise<void>
  loadMoreFile: () => Promise<void>
  openDiff: (request: DiffRequest, terminal?: TerminalSource) => Promise<void>
  setViewerView: (view: 'preview' | 'source') => void
  closeViewer: () => void
}

export function createFileViewer(
  { getState: get, setState: set }: Pick<StoreApi<AppState>, 'getState' | 'setState'>,
  currentCwd: (state: AppState) => string,
  serverReq: (targetId: string, request: MobileServerCall) => Promise<unknown>,
) {
  let viewerToken = 0
  const patchViewer = (token: number, changes: Partial<ViewerState>): void => {
    if (token !== viewerToken) return
    set((state) => (state.viewer ? { viewer: { ...state.viewer, ...changes } } : state))
  }

  const actions: FileViewerActions = {
    openFile: async (location, source) => {
      const terminal = source && 'targetId' in source ? source : undefined
      const project = source && 'project' in source ? source.project : undefined
      const targetId = project?.targetId ?? terminal?.targetId ?? get().selectedTargetId
      if (!targetId || !location.path) return
      const token = ++viewerToken
      set({
        viewer: {
          mode: 'file',
          targetId,
          path: location.path,
          terminal,
          project,
          cwd: project?.path ?? terminal?.cwd ?? currentCwd(get()),
          line: location.line ?? null,
          reply: location.reply,
          loading: true,
          loadingMore: false,
          error: null,
          file: null,
          diff: null,
          diffSource: null,
          diffTruncated: false,
          notice: null,
        },
      })
      try {
        let path = location.path
        if (isHomePath(path)) {
          const home = await serverReq(targetId, { method: 'fs.home', params: {} })
          if (token !== viewerToken) return
          const absolute = expandHomePath(path, home)
          if (!absolute) throw new Error(t('读取主目录失败'))
          path = absolute
          patchViewer(token, { path })
        }
        // 整份预览分段拉取，为网关响应的 JSON 转义留出余量。
        const pdf = isPdfPath(path)
        const params = isImagePath(path) || pdf
          ? { path, encoding: 'base64' as const, ...(project ? { length: PROJECT_PREVIEW_MAX_BYTES } : pdf ? { length: 5 * 1024 * 1024 } : {}) }
          : { path, length: !project && isHtmlPath(path) ? HTML_READ_CHUNK_BYTES : READ_CHUNK_BYTES, reply: location.reply }
        const read = async (offset?: number) => {
          const request = offset === undefined ? { ...params, ...(project ? {} : { searchWorktrees: true }) } : { ...params, path, offset }
          const file = parseFsRead(await serverReq(targetId, { method: 'fs.read', params: request }), path)
          if (!file) throw new Error(t('电脑返回的文件内容格式不正确'))
          return file
        }
        const first = await read()
        path = first.path
        const current = () => token === viewerToken
        const result = project ? await completeTextRead(first, read, current, PROJECT_PREVIEW_MAX_BYTES)
          : isHtmlPath(path) ? await completeHtmlRead(first, read, current) : first
        const moved = projectPathKey(path) !== projectPathKey(params.path)
        patchViewer(token, {
          loading: false,
          file: project && result.size > PROJECT_PREVIEW_MAX_BYTES ? { ...result, content: '' } : result,
          // 续读、复制路径和下载都要使用实际打开的文件。
          ...(moved ? { path, notice: t('会话目录中没有该文件，已打开同一仓库另一个工作区中的文件') } : {}),
        })
      } catch (err) {
        patchViewer(token, { loading: false, error: viewerError(err, t('读取文件失败')) })
      }
    },

    loadMoreFile: async () => {
      const viewer = get().viewer
      const file = viewer?.file
      if (!viewer || viewer.mode !== 'file' || viewer.project || !file || !file.truncated || viewer.loadingMore) return
      const token = viewerToken
      patchViewer(token, { loadingMore: true, error: null })
      try {
        const raw = await serverReq(viewer.targetId, { method: 'fs.read', params: {
          path: viewer.path,
          offset: nextOffset(file),
          length: READ_CHUNK_BYTES,
          reply: viewer.reply,
        } })
        const next = parseFsRead(raw, viewer.path)
        if (!next) throw new Error(t('电脑返回的文件内容格式不正确'))
        const current = token === viewerToken ? get().viewer?.file : null
        patchViewer(token, { loadingMore: false, file: current ? appendRead(current, next) : next })
      } catch (err) {
        patchViewer(token, { loadingMore: false, error: viewerError(err, t('加载更多失败')) })
      }
    },

    openDiff: async (request, terminal) => {
      const targetId = terminal?.targetId ?? get().selectedTargetId
      if (!targetId || !request.path) return
      // 只显示 Agent 改动卡片自带的 diff，不再读取 Git 工作区。
      const diff = typeof request.diff === 'string' && request.diff.trim() ? request.diff : null
      viewerToken += 1
      set({
        viewer: {
          mode: 'diff',
          targetId,
          path: request.path,
          terminal,
          cwd: terminal?.cwd ?? currentCwd(get()),
          line: null,
          loading: false,
          loadingMore: false,
          error: diff ? null : t('这次改动没有附带差异'),
          file: null,
          diff,
          diffSource: diff ? 'card' : null,
          diffTruncated: false,
          notice: null,
        },
      })
    },

    setViewerView: (view) => patchViewer(viewerToken, { view }),

    closeViewer: () => {
      viewerToken += 1
      set({ viewer: null })
    },
  }

  return {
    actions,
    invalidate() { viewerToken += 1 },
  }
}
