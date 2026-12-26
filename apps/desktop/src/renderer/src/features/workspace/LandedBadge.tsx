import { useEffect, useRef, useState } from 'react'
import { landedText, pullDetail, pullDraft, pullLabel, t, type LandedStatus } from '@qn/codex-client'
import type { GitBranchStatus } from '@qn/protocol'
import { serverCall } from './serverCall'

type Listener = (status: LandedStatus | null) => void
type Watch = {
  listeners: Set<Listener>
  value: LandedStatus | null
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
        void serverCall(targetId, 'git.worktree.landed', { cwd, ...(id ? { id } : {}) }).then(({ status }) => {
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

export function LandedBadge({ targetId, cwd, id, place, running, git, append }: Props) {
  const key = JSON.stringify([targetId, cwd, id])
  const ref = useRef<HTMLSpanElement>(null)
  const [result, setResult] = useState<{ key: string; status: LandedStatus | null }>()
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
  // 主工作区的未提交改动属于项目，不能给每个对话都算一份。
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
            const fresh = await serverCall(targetId, 'git.worktree.landed', { cwd, failureFor: pr.url })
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
  const { label, detail } = landedText(status)
  // worktree 列表用颜色帮助判断能否清理，其他位置常驻显示，只用灰色小字。
  const tone = place !== 'worktree' ? 'text-qn-muted'
    : status.state === 'dirty' ? 'text-qn-warn' : status.state === 'landed' ? 'text-qn-ok' : 'text-qn-muted'
  // 没有待处理内容，或分支徽标的 ↑ 已表达同一件事时，不重复显示。
  const quiet = place === 'thread' ? status.state === 'landed'
    : place === 'status' && (status.state === 'landed' ? status.base === 'origin/' + status.branch
      : status.state === 'ahead' && git?.upstream === status.base)
  return (
    <><span ref={ref} hidden={quiet} className={`shrink-0 text-ui-xs font-normal whitespace-nowrap tabular-nums ${tone}`}
      aria-label={`${label} · ${detail}`} data-qn-tip={detail}>
      {place === 'status' && status.state === 'dirty' && (
        <span aria-hidden className="mr-1 inline-block size-1.5 rounded-full bg-qn-warn align-middle" />
      )}
      {!quiet && label}
    </span>{link}</>
  )
}
