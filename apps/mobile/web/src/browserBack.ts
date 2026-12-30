import { flushSync } from 'react-dom'
import { getBackHandlerCount, onBackStackChange } from './backStack'
import { useApp, type AppState } from './store'

function appDepth(state: AppState): number | null {
  if (state.booting) return null
  if (!state.connections.length || (state.activeId && state.needsRepair[state.activeId])) return 0

  // 工作台和连接页是网页版的根页。子页面沿用应用内返回时保存的来源。
  const parents = {
    form: state.form?.returnPage ?? 'connections',
    chat: state.chatReturnPage,
    threads: state.threadsReturnPage,
    projects: state.projectsReturnPage,
    targets: state.targetsReturnPage,
  }
  // 从项目列表打开的预览是全屏弹层，已由返回栈计数。
  let depth = state.viewer && !state.viewer.project ? 1 : 0
  let page = state.page
  while (page !== 'workspace' && page !== 'connections') {
    depth++
    page = parents[page]
  }
  return depth
}

function historyDepth(state: unknown): number {
  if (!state || typeof state !== 'object' || !('qnMobileBackDepth' in state)) return 0
  const depth = state.qnMobileBackDepth
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0 ? depth : 0
}

export function startBrowserBack(goBack: () => boolean): () => void {
  const history = window.history
  let depth = historyDepth(history.state)
  let pendingDepth: number | null = null
  let scheduled = false
  let stopped = false

  function readDepth(): number | null {
    const page = appDepth(useApp.getState())
    return page === null ? null : page + getBackHandlerCount()
  }

  function scheduleSync() {
    if (scheduled) return
    scheduled = true
    // 页面和弹层可能在同一次操作中一同切换，合并成一次历史更新。
    queueMicrotask(() => {
      scheduled = false
      if (stopped || pendingDepth !== null) return
      const next = readDepth()
      if (next === null) return
      if (next < depth) {
        pendingDepth = next
        history.go(next - depth)
        return
      }
      while (depth < next) {
        history.pushState({ qnMobileBackDepth: ++depth }, '')
      }
    })
  }

  function onPopState(event: PopStateEvent) {
    const previous = pendingDepth ?? depth
    pendingDepth = null
    depth = historyDepth(event.state)
    if (depth < previous) {
      let visible = readDepth()
      while (visible !== null && visible > depth) {
        // 先提交关弹层的更新，再处理浏览器一次退回多个历史记录的情况。
        flushSync(() => { goBack() })
        const next = readDepth()
        if (next === null || next >= visible) break
        visible = next
      }
    }
    scheduleSync()
  }

  const stopApp = useApp.subscribe((state, previous) => {
    if (appDepth(state) !== appDepth(previous)) scheduleSync()
  })
  const stopStack = onBackStackChange(scheduleSync)
  window.addEventListener('popstate', onPopState)
  scheduleSync()
  return () => {
    stopped = true
    window.removeEventListener('popstate', onPopState)
    stopStack()
    stopApp()
  }
}
