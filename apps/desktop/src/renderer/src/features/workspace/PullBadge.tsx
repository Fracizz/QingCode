import { useEffect, useRef, useState } from 'react'
import { pullDetail, pullDraft, pullLabel, t, type BranchPullStatus } from '@qn/codex-client'
import type { GitBranchStatus } from '@qn/protocol'
import { serverCall } from './serverCall'

type Listener = (status: BranchPullStatus | null) => void
type Watch = {
  listeners: Set<Listener>
  value: BranchPullStatus | null
  timer?: ReturnType<typeof setTimeout>
  pending?: boolean
  refresh: () => void
}

const watches = new Map<string, Watch>()

// 同一项目可能同时显示几十个对话，按目录共用一次读取和一个刷新计时器。
function subscribe(key: string, targetId: string, cwd: string, id: string | undefined, notify: Listener) {
  let watch = watches.get(key)
  if (!watch) {
    const entry: Watch = {
      listeners: new Set(), value: null,
      refresh: () => {
        if (entry.pending || document.hidden || !entry.listeners.size) return
        clearTimeout(entry.timer)
        entry.pending = true
        void serverCall(targetId, 'git.pr.status', { cwd, ...(id ? { id } : {}) }).then(({ status }) => {
          entry.value = status
        }).catch(() => { entry.value = null }).finally(() => {
          entry.pending = false
          for (const listener of entry.listeners) listener(entry.value)
          if (entry.listeners.size && entry.value) entry.timer = setTimeout(entry.refresh, entry.value.pull?.pr?.running ? 30_000 : 60_000)
        })
      },
    }
    watch = entry
    watches.set(key, watch)
    document.addEventListener('visibilitychange', watch.refresh)
  }
  watch.listeners.add(notify)
  notify(watch.value)
  if (watch.listeners.size === 1) watch.refresh()
  return () => {
    watch.listeners.delete(notify)
    if (watch.listeners.size) return
    clearTimeout(watch.timer)
    document.removeEventListener('visibilitychange', watch.refresh)
    watches.delete(key)
  }
}

type Props = {
  targetId: string
  cwd: string
  place: 'status' | 'thread' | 'worktree' | 'git' | 'composer'
  /** 底栏旁边分支徽标的状态，用来避免重复显示，并在切换分支或提交后立即重读 */
  git?: GitBranchStatus
  append?: (text: string) => void
  id?: string
  running?: boolean
}

export function PullBadge({ targetId, cwd, id, place, running, git, append }: Props) {
  const key = JSON.stringify([targetId, cwd, id])
  const ref = useRef<HTMLSpanElement>(null)
  const [result, setResult] = useState<{ key: string; status: BranchPullStatus | null }>()
  const previous = useRef(running)
  const [loading, setLoading] = useState(false)
  const add = useRef(append)
  useEffect(() => {
    add.current = append
    return () => { add.current = undefined }
  }, [append])
  useEffect(() => {
    const row = ref.current?.parentElement
    if (!row || typeof IntersectionObserver === 'undefined') return
    let stop: (() => void) | undefined
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) {
        stop ??= subscribe(key, targetId, cwd, id, (status) => setResult({ key, status }))
      } else {
        stop?.()
        stop = undefined
      }
    })
    observer.observe(row)
    return () => { observer.disconnect(); stop?.() }
  }, [key, targetId, cwd, id])
  useEffect(() => {
    if (previous.current && !running) watches.get(key)?.refresh()
    previous.current = running
  }, [key, running])
  const revision = git && JSON.stringify([git.branch, git.ahead, git.behind])
  const lastRevision = useRef(revision)
  useEffect(() => {
    if (lastRevision.current !== revision) watches.get(key)?.refresh()
    lastRevision.current = revision
  }, [key, revision])

  const status = result?.key === key ? result.status : null
  // 刚切换分支时旧结果还在，等新结果返回再显示，避免和旁边的分支名对不上。
  if (!status || (place === 'thread' && !status.linked) || (git?.branch && git.branch !== status.branch)) {
    return <span hidden ref={ref} />
  }
  const info = status.pull
  const pr = info?.pr
  const description = info ? pullDetail(info) : ''
  if (place === 'composer') {
    if (!pr || pr.ci !== 'failed' || info?.error || !append) return <span hidden ref={ref} />
    return <span ref={ref} className="flex justify-center">
      <button className="qn-button-subtle qn-button-sm" disabled={loading} data-qn-tip={description}
        onClick={async () => {
          setLoading(true)
          try {
            const fresh = await serverCall(targetId, 'git.pr.status', { cwd, failureFor: pr.url })
            const current = fresh.status?.pull
            if (current?.pr?.url === pr.url && current.pr.ci === 'failed' && !current.error) {
              add.current?.(pullDraft(current.pr, fresh.failureLog))
            }
          } catch { watches.get(key)?.refresh() } finally { setLoading(false) }
        }}>{pullLabel(pr)} · {t('让 Agent 修复')}</button>
    </span>
  }
  const link = pr && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url) && (
    <button className={`qn-button-subtle max-w-full truncate ${place === 'status' ? 'qn-button-xs' : 'qn-button-sm'}`} data-qn-tip={description}
      aria-label={pullLabel(pr) + ' · ' + description} onClick={(event) => {
        event.stopPropagation()
        void window.qn?.openExternalLink?.(pr.url)
      }}>{pullLabel(pr)}{place === 'git' && ' · ' + description}</button>
  )
  if (place === 'git') return <span ref={ref} className="block truncate text-ui-xs text-qn-muted">{link || description}</span>
  return <span ref={ref} hidden={!link}>{link}</span>
}
