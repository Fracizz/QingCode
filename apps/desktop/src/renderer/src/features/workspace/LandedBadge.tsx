import { useEffect, useRef, useState } from 'react'
import { landedText, type LandedStatus } from '@qn/codex-client'
import { serverCall } from './serverCall'

/** 管理页的快照。只在行首次可见或用户切换比较分支时读，PR 轮询不触发重算。 */
export function LandedBadge({ targetId, cwd, id, targetRef }: {
  targetId: string
  cwd: string
  id: string
  targetRef?: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const key = JSON.stringify([targetId, cwd, id, targetRef])
  const [result, setResult] = useState<{ key: string; status: LandedStatus | null }>()
  useEffect(() => {
    const row = ref.current?.parentElement
    if (!row || typeof IntersectionObserver === 'undefined') return
    let active = true
    let requested = false
    const observer = new IntersectionObserver((entries) => {
      if (!active || requested || !entries.some((entry) => entry.isIntersecting)) return
      requested = true
      observer.disconnect()
      void serverCall(targetId, 'git.worktree.landed', { cwd, id, targetRef }).then(({ status }) => {
        // 旧服务只比较远端默认分支，不能把它的结果当成所选分支的状态。
        if (active) setResult({ key, status: typeof status?.remote === 'boolean' ? status : null })
      }).catch(() => { if (active) setResult({ key, status: null }) })
    })
    observer.observe(row)
    return () => { active = false; observer.disconnect() }
  }, [key, targetId, cwd, id, targetRef])

  const status = result?.key === key ? result.status : null
  if (!status) return <span hidden ref={ref} />
  const { label, detail } = landedText(status)
  const tone = status.state === 'dirty' ? 'text-qn-warn' : status.state === 'landed' ? 'text-qn-ok' : 'text-qn-muted'
  return <span ref={ref} className={`min-w-0 max-w-full truncate text-ui-xs tabular-nums ${tone}`}
    aria-label={`${label} · ${detail}`} data-qn-tip={detail}>{label} · {status.base}</span>
}
