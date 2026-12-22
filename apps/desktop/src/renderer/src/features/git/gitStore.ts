import { create } from 'zustand'
import type { FsChangedEvt, GitBranch, GitBranchStatus, GitCommit, GitStatusResult } from '@qn/protocol'
import { t } from '@qn/codex-client'
import { on } from '../../lib/backend'
import { isSamePath, isWithinPath } from '../explorer/treeModel'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import {
  branchesStale,
  describeGitError,
  mergeCommitRefs,
  mergeLogFirstPage,
  needsLiteralPath,
  repoKey,
  sameBranchStatus,
  sameBranches,
  sameCommitTopology,
  sameDiffStats,
  sameStatus,
  type DiffStats,
} from './gitModel'

// 面板可见期间轮询与窗口聚焦刷新在模块级维护，组件挂载/卸载只登记与注销。
const POLL_MS = 5_000
// 文件树另有 fs.changed 触发刷新，轮询只兜底命令行提交和未监听目录，间隔放宽以照顾大仓库。
const TREE_POLL_TICKS = 3
const CHANGE_DELAY_MS = 1_000
// 构建或安装依赖时文件持续变化，限制由此触发的 git status 频率。
const CHANGE_MIN_GAP_MS = 5_000
const LOG_PAGE = 30
// 与服务端 git.log 的单次上限一致。
const LOG_MAX = 500
const UNSUPPORTED_CODES = ['method', 'unknown_method', 'not_implemented']

export type GitCommitFile = { path: string; origPath?: string; status: string }
export type GitBranches = {
  current: string | null
  local: GitBranch[]
  remote: GitBranch[]
}

export type GitRepoState = {
  status: GitStatusResult | null
  branchStatus: GitBranchStatus | null
  branches: GitBranches | null
  /** 增删行数，晚于 status 到达。空表示尚未读取、没有改动或目标不支持。 */
  diffStats: DiffStats | null
  commits: GitCommit[]
  commitFiles: Record<string, GitCommitFile[]>
  hasMore: boolean
  logLoading: boolean
  loading: boolean
  /** 读取 status/branches/log 的错误；errorCode 用于空态区分 not_repo / git_missing。 */
  error: string | null
  errorCode: string | null
  /** 操作失败单独保留，避免随后一次成功刷新把提示抹掉。 */
  operationError: string | null
  /** git.log 失败不影响 status / branches 展示，单独给历史页用。 */
  historyError: string | null
  /** 非空时表示有操作在跑，按钮据此禁用，防止重复点击。 */
  operation: string | null
}

const emptyRepo = (): GitRepoState => ({
  status: null,
  branchStatus: null,
  branches: null,
  diffStats: null,
  commits: [],
  commitFiles: {},
  hasMore: false,
  logLoading: false,
  loading: false,
  error: null,
  errorCode: null,
  operationError: null,
  historyError: null,
  operation: null,
})

type RepoPatch = Partial<GitRepoState> | ((prev: GitRepoState) => Partial<GitRepoState>)

export type GitStore = {
  repos: Record<string, GitRepoState>
  /** includeLog=false 时只刷 status/branches，供高频轮询使用。 */
  refresh: (targetId: string, cwd: string, includeLog?: boolean) => Promise<void>
  refreshBranch: (targetId: string, cwd: string) => Promise<void>
  /** again：已有读取在途时，等它结束后再读一次。 */
  refreshStats: (targetId: string, cwd: string, again?: boolean) => Promise<void>
  loadMore: (targetId: string, cwd: string) => Promise<void>
  loadCommitFiles: (targetId: string, cwd: string, commit: string) => Promise<GitCommitFile[]>
  stage: (targetId: string, cwd: string, paths: string[]) => Promise<boolean>
  unstage: (targetId: string, cwd: string, paths: string[]) => Promise<boolean>
  discard: (
    targetId: string,
    cwd: string,
    paths: string[],
    includeUntracked?: boolean,
  ) => Promise<boolean>
  commit: (targetId: string, cwd: string, message: string, amend?: boolean) => Promise<boolean>
  switchBranch: (targetId: string, cwd: string, branch: string, create?: boolean) => Promise<boolean>
  fetch: (targetId: string, cwd: string) => Promise<boolean>
  pull: (targetId: string, cwd: string) => Promise<boolean>
  push: (targetId: string, cwd: string) => Promise<boolean>
  clearError: (targetId: string, cwd: string) => void
}

// 同一仓库的并发刷新/分页/提交文件读取合并，避免轮询与操作互相覆盖。
const refreshing = new Map<string, Promise<void>>()
const readingBranch = new Map<string, Promise<void>>()
// 合并在途刷新时保留「强度」：整刷请求搭上轮询的车也要带上 log。
const refreshWithLog = new Map<string, boolean>()
const readingStats = new Map<string, Promise<void>>()
const statsAgain = new Set<string>()
// 改动很多的仓库统计一次要几秒。轮询按上次耗时的十倍错开，手动刷新和暂存、提交等操作不受限制。
const statsDue = new Map<string, number>()
// 旧版 daemon 没有 git.diffStat。按目标记住，重新连接后再试，升级后无需重启应用。
const statsUnsupported = new Set<string>()
const paging = new Set<string>()
const readingFiles = new Map<string, Promise<GitCommitFile[]>>()

type PollingView = 'panel' | 'tree' | 'badge'
type RepoContext = {
  targetId: string
  cwd: string
  panel: number
  tree: number
  badge: number
  ticks: number
  changeTimer: ReturnType<typeof setTimeout> | null
  changedAt: number
}
const visibleRepos = new Map<string, RepoContext>()
let pollTimer: ReturnType<typeof setInterval> | null = null
let listenersAttached = false

const isHidden = (): boolean => typeof document !== 'undefined' && document.hidden === true

const isPlainFolder = (key: string): boolean => {
  const code = useGit.getState().repos[key]?.errorCode
  return code === 'not_repo' || code === 'git_missing'
}

/** foreground 表示窗口刚回到前台，此时连同历史整刷。 */
function refreshVisible(foreground: boolean): void {
  if (isHidden()) return
  const state = useGit.getState()
  for (const [key, context] of visibleRepos) {
    // 操作期间的状态以操作结束后的整刷为准，跳过轮询。
    if (state.repos[key]?.operation) continue
    if (context.panel) {
      void state.refresh(context.targetId, context.cwd, foreground)
      continue
    }
    if (context.tree) {
      context.ticks += 1
      // 普通目录不反复探测，回到前台时再试，以便识别新初始化的仓库。
      const due = foreground || (context.ticks % TREE_POLL_TICKS === 0 && !isPlainFolder(key))
      if (due) {
        void state.refresh(context.targetId, context.cwd, false)
        continue
      }
    }
    if (context.badge) void state.refreshBranch(context.targetId, context.cwd)
  }
}

/** 文件变化后刷新文件树标识。在途的读取可能早于这次变化，等它结束再读一次。 */
function scheduleChangedRefresh(key: string, context: RepoContext): void {
  if (context.changeTimer !== null) return
  const delay = Math.max(CHANGE_DELAY_MS, context.changedAt + CHANGE_MIN_GAP_MS - Date.now())
  context.changeTimer = setTimeout(() => {
    void (async () => {
      await refreshing.get(key)
      context.changeTimer = null
      context.changedAt = Date.now()
      const state = useGit.getState()
      // 等待期间可能已切走。操作结束后会自行整刷。
      if (visibleRepos.get(key) !== context || !context.tree || isHidden() || state.repos[key]?.operation) return
      await state.refresh(context.targetId, context.cwd, false)
    })()
  }, delay)
}

/** 可见的面板、文件树和分支徽标共用轮询。文件树降频读取完整状态，只有徽标时仅读取分支及上游。 */
export function startGitPolling(targetId: string, cwd: string, view: PollingView = 'panel'): () => void {
  const key = repoKey(targetId, cwd)
  const existing = visibleRepos.get(key)
  const context: RepoContext = existing ?? {
    targetId, cwd, panel: 0, tree: 0, badge: 0, ticks: 0, changeTimer: null, changedAt: 0,
  }
  context[view] += 1
  if (!existing) visibleRepos.set(key, context)

  if (!listenersAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
    // 回到前台/窗口聚焦时整刷（含历史），常规轮询只看工作区与分支。
    const onForeground = () => refreshVisible(true)
    window.addEventListener('focus', onForeground)
    document.addEventListener('visibilitychange', () => {
      if (!isHidden()) onForeground()
    })
    listenersAttached = true
  }
  if (pollTimer === null) pollTimer = setInterval(() => refreshVisible(false), POLL_MS)

  let done = false
  return () => {
    if (done) return
    done = true
    context[view] -= 1
    if (!context.tree && context.changeTimer !== null) {
      clearTimeout(context.changeTimer)
      context.changeTimer = null
    }
    if (context.panel || context.tree || context.badge) return
    visibleRepos.delete(key)
    if (visibleRepos.size === 0 && pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }
}

function branchFields({ root, branch, upstream, ahead, behind }: GitStatusResult): GitBranchStatus {
  return { root, branch, upstream, ahead, behind }
}

async function readBranch(targetId: string, cwd: string): Promise<GitBranchStatus> {
  try {
    return await serverCall(targetId, 'git.branchStatus', { cwd })
  } catch (err) {
    if (!UNSUPPORTED_CODES.includes(describeGitError(err).code ?? '')) throw err
    // 尚未升级的目标仍可显示原有徽标，仅在该目标回退状态读取。
    return branchFields(await serverCall(targetId, 'git.status', { cwd }))
  }
}

export const useGit = create<GitStore>((set, get) => {
  const repo = (key: string): GitRepoState => get().repos[key] ?? emptyRepo()
  const patch = (key: string, update: RepoPatch): void => {
    set((state) => {
      const prev = state.repos[key] ?? emptyRepo()
      const next = typeof update === 'function' ? update(prev) : update
      // 空补丁不产生新引用，订阅方不会重渲染。
      if (state.repos[key] && Object.keys(next).length === 0) return state
      return { repos: { ...state.repos, [key]: { ...prev, ...next } } }
    })
  }

  const run = async (
    targetId: string,
    cwd: string,
    name: string,
    work: () => Promise<unknown>,
  ): Promise<boolean> => {
    const key = repoKey(targetId, cwd)
    if (repo(key).operation) return false
    patch(key, { operation: name, operationError: null })
    try {
      await work()
      await get().refresh(targetId, cwd, true)
      patch(key, { operation: null })
      return true
    } catch (err) {
      patch(key, { operation: null, operationError: describeGitError(err).message })
      // 操作可能已产生部分变更；刷新失败时不覆盖操作错误。
      try {
        await get().refresh(targetId, cwd, false)
      } catch {
        // refresh 内部已吞掉错误，这里只留意图说明。
      }
      return false
    }
  }

  // 旧目标会把文件名当成通配模式。批量操作整批拒绝，避免只改了部分文件。
  const checkPaths = (targetId: string, cwd: string, paths: string[]) => {
    const status = repo(repoKey(targetId, cwd)).status
    if (!status?.supportsLiteralPaths && paths.some(needsLiteralPath)) {
      throw new Error(t('目标服务可能把文件名当成路径模式，请先升级目标服务。'))
    }
    return status
  }

  return {
    repos: {},

    refreshBranch: (targetId, cwd) => {
      const key = repoKey(targetId, cwd)
      const active = refreshing.get(key) ?? readingBranch.get(key)
      if (active) return active
      const previousStatus = repo(key).status
      const task = (async () => {
        let branchStatus: GitBranchStatus | null
        try {
          branchStatus = await readBranch(targetId, cwd)
          // 旧版轻量接口省略根目录时，沿用 Git 面板已查到的根目录。
          if (!branchStatus.root && previousStatus) branchStatus = { ...branchStatus, root: previousStatus.root }
        } catch (err) {
          const { code } = describeGitError(err)
          if (code !== 'not_repo' && code !== 'git_missing') return
          branchStatus = null
        }
        // 面板途中开始刷新时，由它的完整状态更新徽标。
        if (refreshing.has(key) || repo(key).status !== previousStatus) return
        patch(key, (prev) => sameBranchStatus(prev.branchStatus, branchStatus) ? {} : { branchStatus })
      })().finally(() => { readingBranch.delete(key) })
      readingBranch.set(key, task)
      return task
    },

    refreshStats: (targetId, cwd, again = false) => {
      const key = repoKey(targetId, cwd)
      const active = readingStats.get(key)
      if (active) {
        if (again) statsAgain.add(key)
        return active
      }
      if (!again && performance.now() < (statsDue.get(key) ?? 0)) return Promise.resolve()
      const task = (async () => {
        do {
          statsAgain.delete(key)
          let diffStats: DiffStats | null = null
          if (repo(key).status?.files.length && !statsUnsupported.has(targetId)) {
            const started = performance.now()
            try {
              diffStats = await serverCall(targetId, 'git.diffStat', { cwd })
            } catch (err) {
              // 行数只是辅助信息，读取失败不提示，保留已有数字等下次刷新。
              if (!UNSUPPORTED_CODES.includes(describeGitError(err).code ?? '')) continue
              statsUnsupported.add(targetId)
            } finally {
              const pause = (performance.now() - started) * 10
              if (pause > POLL_MS) statsDue.set(key, performance.now() + pause)
              else statsDue.delete(key)
            }
          }
          patch(key, (prev) => sameDiffStats(prev.diffStats, diffStats) ? {} : { diffStats })
        } while (statsAgain.has(key))
      })().finally(() => { readingStats.delete(key) })
      readingStats.set(key, task)
      return task
    },

    refresh: async (targetId, cwd, includeLog = true) => {
      const key = repoKey(targetId, cwd)
      const active = refreshing.get(key)
      if (active) {
        if (includeLog) refreshWithLog.set(key, true)
        return active
      }
      refreshWithLog.set(key, includeLog)
      const task = (async () => {
        const before = repo(key)
        // 后台轻量轮询不切 loading：否则每 5s 两次无意义重渲染，刷新按钮也会一直闪转。
        const quiet = !includeLog && before.status !== null
        if (!quiet) patch(key, { loading: true })
        try {
          let status: GitStatusResult
          let branches: GitBranches | null
          if (quiet) {
            status = await serverCall(targetId, 'git.status', { cwd })
            // 分支列表只在 HEAD/分支变化时重读，轮询从 2 个请求降为 1 个。
            branches =
              before.branches && !branchesStale(before.status, status)
                ? before.branches
                : await serverCall(targetId, 'git.branches', { cwd })
          } else {
            ;[status, branches] = await Promise.all([
              serverCall(targetId, 'git.status', { cwd }),
              serverCall(targetId, 'git.branches', { cwd }),
            ])
          }
          patch(key, (prev) => {
            const next: Partial<GitRepoState> = {}
            if (!sameStatus(prev.status, status)) next.status = status
            if (!sameBranchStatus(prev.branchStatus, status)) next.branchStatus = branchFields(status)
            if (!sameBranches(prev.branches, branches)) next.branches = branches
            if (prev.loading) next.loading = false
            if (prev.error !== null) next.error = null
            if (prev.errorCode !== null) next.errorCode = null
            return next
          })
        } catch (err) {
          const info = describeGitError(err)
          const stale = info.code === 'not_repo' || info.code === 'git_missing'
          patch(key, {
            loading: false,
            error: info.message,
            errorCode: info.code,
            ...(stale ? { status: null, branchStatus: null, branches: null, diffStats: null } : {}),
          })
          return
        }
        // 先显示文件列表，行数随后补上。文件树和徽标用不到行数，不触发读取。
        if (visibleRepos.get(key)?.panel && !isHidden()) {
          void get().refreshStats(targetId, cwd, refreshWithLog.get(key) ?? includeLog)
        }
        // log 单独失败只影响历史列表，不能挡住工作区状态。
        if (!(refreshWithLog.get(key) ?? includeLog)) return
        try {
          // 按已加载的数量重读，后续分页里的引用标记才能一并更新。
          const limit = Math.min(LOG_MAX, Math.max(LOG_PAGE, repo(key).commits.length))
          const log = await serverCall(targetId, 'git.log', { cwd, limit, skip: 0 })
          patch(key, (prev) => {
            const next: Partial<GitRepoState> = {}
            const fullPage = log.commits.length >= limit
            const merged = mergeLogFirstPage(prev.commits, log.commits, fullPage)
            if (merged) {
              next.commits = merged
              next.hasMore = fullPage
            } else {
              const commits = mergeCommitRefs(prev.commits, log.commits)
              if (commits !== prev.commits) next.commits = commits
            }
            if (prev.historyError !== null) next.historyError = null
            return next
          })
        } catch (err) {
          patch(key, { historyError: describeGitError(err, t('读取提交历史失败')).message })
        }
      })().finally(() => {
        refreshing.delete(key)
        refreshWithLog.delete(key)
      })
      refreshing.set(key, task)
      return task
    },

    loadMore: async (targetId, cwd) => {
      const key = repoKey(targetId, cwd)
      const current = repo(key)
      const last = current.commits.at(-1)
      if (paging.has(key) || !current.hasMore || current.loading || !last) return
      paging.add(key)
      patch(key, { logLoading: true })
      try {
        const result = await serverCall(targetId, 'git.log', {
          cwd,
          limit: LOG_PAGE + 1,
          skip: current.commits.length - 1,
        })
        if (repo(key).commits !== current.commits) return
        // 多取上一页最后一条来核对分页边界；边界变化后，即使首页相同也要丢掉旧分页。
        const [anchor, ...commits] = result.commits
        const seen = new Set(current.commits.map(({ hash }) => hash))
        if (!anchor || !sameCommitTopology(last, anchor) || commits.some(({ hash }) => seen.has(hash))) {
          if (current.commits.length > LOG_PAGE) patch(key, { commits: current.commits.slice(0, LOG_PAGE) })
          await get().refresh(targetId, cwd)
          return
        }
        patch(key, {
          commits: commits.length ? [...current.commits, ...commits] : current.commits,
          hasMore: commits.length >= LOG_PAGE,
          historyError: null,
        })
      } catch (err) {
        if (repo(key).commits === current.commits) {
          patch(key, { historyError: describeGitError(err, t('加载更多提交失败')).message })
        }
      } finally {
        paging.delete(key)
        patch(key, { logLoading: false })
      }
    },

    loadCommitFiles: async (targetId, cwd, commit) => {
      const key = repoKey(targetId, cwd)
      const cached = repo(key).commitFiles[commit]
      if (cached) return cached
      const taskKey = `${key}:${commit}`
      const active = readingFiles.get(taskKey)
      if (active) return active
      const task = (async () => {
        const result = await serverCall(targetId, 'git.commitFiles', { cwd, commit })
        patch(key, (prev) => ({ commitFiles: { ...prev.commitFiles, [commit]: result.files } }))
        return result.files
      })().finally(() => readingFiles.delete(taskKey))
      readingFiles.set(taskKey, task)
      return task
    },

    stage: (targetId, cwd, paths) =>
      run(targetId, cwd, 'stage', () => {
        checkPaths(targetId, cwd, paths)
        return serverCall(targetId, 'git.stage', { cwd, paths })
      }),
    unstage: (targetId, cwd, paths) =>
      run(targetId, cwd, 'unstage', () => {
        checkPaths(targetId, cwd, paths)
        return serverCall(targetId, 'git.unstage', { cwd, paths })
      }),
    discard: (targetId, cwd, paths, includeUntracked = false) =>
      run(targetId, cwd, 'discard', () =>
        serverCall(targetId, 'git.discard', {
          cwd, paths, includeUntracked,
          ...(checkPaths(targetId, cwd, paths)?.supportsDiscardUnstaged ? { source: 'index' } : {}),
        }),
      ),
    commit: (targetId, cwd, message, amend = false) =>
      run(targetId, cwd, 'commit', () =>
        serverCall(targetId, 'git.commit', { cwd, message, amend }),
      ),
    switchBranch: (targetId, cwd, branch, create = false) =>
      run(targetId, cwd, 'switch', () =>
        serverCall(targetId, 'git.switch', { cwd, branch, create }),
      ),
    fetch: (targetId, cwd) =>
      run(targetId, cwd, 'fetch', () => serverCall(targetId, 'git.fetch', { cwd })),
    pull: (targetId, cwd) =>
      run(targetId, cwd, 'pull', () => serverCall(targetId, 'git.pull', { cwd })),
    push: (targetId, cwd) =>
      run(targetId, cwd, 'push', async () => {
        // 尚无 upstream 时让首个 push 同时建立跟踪关系。
        const setUpstream = !repo(repoKey(targetId, cwd)).status?.upstream
        await serverCall(targetId, 'git.push', {
          cwd,
          ...(setUpstream ? { setUpstream: true } : {}),
        })
      }),

    clearError: (targetId, cwd) => {
      patch(repoKey(targetId, cwd), {
        error: null,
        errorCode: null,
        operationError: null,
        historyError: null,
      })
    },
  }
})

onServerEvt<FsChangedEvt>('fs.changed', (targetId, payload) => {
  const paths = Array.isArray(payload?.paths)
    ? payload.paths.filter((item): item is string => typeof item === 'string')
    : []
  for (const [key, context] of visibleRepos) {
    if (context.targetId !== targetId || !context.tree || isPlainFolder(key)) continue
    if (paths.some((path) => isSamePath(context.cwd, path) || isWithinPath(path, context.cwd))) {
      scheduleChangedRefresh(key, context)
    }
  }
})

on('target.state', ({ id, state }) => {
  if (state === 'ready') statsUnsupported.delete(id)
})

/** 供对话在 turn 结束时调用；目标与 cwd 决定刷新哪个分仓。 */
export function refreshGit(targetId: string, cwd: string): Promise<void> {
  return useGit.getState().refresh(targetId, cwd)
}
