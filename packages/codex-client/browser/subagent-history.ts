import {
  mergeSubagentHistory, prependThreadHistory, readSubagentThread, readThreadHistoryPage, streamingReplyId, subagentUsageLabel, t,
  type CodexRpcLike, type ItemView, type SubagentEntry, type ThreadView,
} from '../src'

type History = Awaited<ReturnType<typeof readSubagentThread>>
const NO_ITEMS: readonly ItemView[] = []
const HISTORY_BATCH = 40

type HistoryHooks = {
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void
  useMemo: <T>(derive: () => T, deps: readonly unknown[]) => T
  useRef: <T>(value: T) => { current: T }
  useState: <T>(value: T) => [T, (value: T | ((previous: T) => T)) => void]
}

// React 由宿主提供，让浏览器入口沿用桌面与手机各自的 React 实例。
export function createUseSubagentHistory(
  { useEffect, useMemo, useRef, useState }: HistoryHooks,
  friendlyError: (error: unknown, fallback: string) => string,
) {
  return function useSubagentHistory(entry: SubagentEntry, live: ThreadView | undefined, rpc: CodexRpcLike | null) {
    const [request, setRequest] = useState(0)
    const [history, setHistory] = useState<{ data: History; beforeRead: readonly ItemView[] } | undefined>(undefined)
    const [error, setError] = useState<string | undefined>(undefined)
    const [loading, setLoading] = useState(Boolean(entry.threadId && rpc))
    const reading = Boolean(rpc && loading)
    const [loadingEarlier, setLoadingEarlier] = useState(false)
    const earlierRequest = useRef<symbol | undefined>(undefined)
    const [limit, setLimit] = useState(HISTORY_BATCH)
    const latestItems = useRef(live?.items ?? NO_ITEMS)
    latestItems.current = live?.items ?? NO_ITEMS
    const threadId = entry.threadId

    useEffect(() => {
      setLimit(HISTORY_BATCH)
      setLoadingEarlier(false)
      if (!rpc || !threadId) return
      let current = true
      const beforeRead = latestItems.current
      setError(undefined)
      setLoading(true)
      void readSubagentThread(rpc, threadId, () => current).then((data) => {
        if (current) setHistory({ data, beforeRead })
      }, (err: unknown) => {
        if (current) setError(friendlyError(err, t('无法读取子代理记录')))
      }).finally(() => {
        if (current) setLoading(false)
      })
      return () => {
        current = false
        earlierRequest.current = undefined
      }
    }, [rpc, threadId, request])

    const view = history?.data.view
    const items = useMemo(() => mergeSubagentHistory(
      history?.data.view?.items ?? NO_ITEMS, live?.items ?? NO_ITEMS, history?.beforeRead ?? NO_ITEMS,
    ), [history, live?.items])
    const streamingId = streamingReplyId(live ?? view ?? undefined)
    const name = history?.data.name || entry.name
    const role = history?.data.role || entry.role
    const model = history?.data.model || entry.model
    const metadata = [role !== name && role, model, subagentUsageLabel(entry.usage)].filter(Boolean).join(' · ')
    const task = entry.task || history?.data.task
    const liveHasOutcome = live?.activity === 'completed' || live?.activity === 'interrupted'
    const turnError = live && (live.status !== 'idle' || liveHasOutcome) ? live.error : view?.error

    function refreshHistory() {
      earlierRequest.current = undefined
      setRequest((value) => value + 1)
    }

    async function showEarlier() {
      if (items.length > limit) {
        setLimit((value) => value + HISTORY_BATCH)
        return
      }
      if (!rpc || !threadId || !view?.historyCursor || earlierRequest.current) return
      const token = Symbol()
      earlierRequest.current = token
      const isCurrent = () => earlierRequest.current === token
      setLoadingEarlier(true)
      setError(undefined)
      try {
        const page = await readThreadHistoryPage(rpc, threadId, view.historyCursor, isCurrent)
        if (!isCurrent()) return
        const next = prependThreadHistory({ threads: { [threadId]: view } }, threadId, page).threads[threadId]
        setHistory((value) => value?.data.view === view ? { ...value, data: { ...value.data, view: next } } : value)
        setLimit(items.length + HISTORY_BATCH)
      } catch (err) {
        if (isCurrent()) setError(friendlyError(err, t('无法读取更早的子代理记录')))
      } finally {
        if (isCurrent()) {
          earlierRequest.current = undefined
          setLoadingEarlier(false)
        }
      }
    }

    return {
      threadId, view, items, streamingId, name, metadata, task, turnError,
      reading, loadingEarlier, limit, error, refreshHistory, showEarlier,
    }
  }
}
