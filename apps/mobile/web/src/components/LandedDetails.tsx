import { useEffect, useRef, useState } from 'react'
import { landedText, pullLabel, pullDetail, pullDraft, t, type LandedStatus } from '@qn/codex-client'
import { serverRpc } from '../client'
import { useApp } from '../store'
import type { Project } from '../types'

/** 只在打开详情后读取，关掉菜单或切换电脑即丢弃迟到的结果。 */
export function LandedDetails({ project, composer }: { project: Project; composer?: boolean }) {
  const { targetId, path: cwd } = project
  const connection = useApp((s) => s.connections.find((item) => item.id === s.activeId))
  const [result, setResult] = useState<{ key: string; status: LandedStatus | null }>()
  const [busy, setBusy] = useState(false)
  const active = useRef<string | null>(null)
  const key = JSON.stringify([connection?.id, connection?.fp, targetId, cwd])
  useEffect(() => {
    if (!connection || !project.trusted) return
    let current = true
    active.current = key
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      if (document.hidden || !current) return
      clearTimeout(timer)
      void serverRpc<{ status: LandedStatus | null }>(connection, {
        targetId, method: 'git.worktree.landed', params: { cwd },
      }).then(({ status }) => {
        if (!current) return
        setResult({ key, status })
        if (status) timer = setTimeout(refresh, status.pull?.pr?.running ? 30_000 : 60_000)
      }).catch(() => { if (current) setResult(undefined) })
    }
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      current = false
      active.current = null
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [connection, targetId, cwd, key, project.trusted])

  if (!project.trusted || result?.key !== key || !result.status) return null
  const info = result.status.pull
  const pr = info?.pr
  if (composer) {
    if (!connection || !pr || pr.ci !== 'failed' || info?.error) return null
    return <button className="px-3 py-1 text-xs text-qn-warn" disabled={busy} onClick={async () => {
      setBusy(true)
      try {
        const fresh = await serverRpc<{ status: LandedStatus | null; failureLog?: string }>(connection, {
          targetId, method: 'git.worktree.landed', params: { cwd, failureFor: pr.url },
        })
        const latest = fresh.status?.pull
        if (active.current !== key || latest?.pr?.url !== pr.url || latest.pr.ci !== 'failed' || latest.error) return
        const state = useApp.getState()
        state.setDraftText([state.draftText, pullDraft(latest.pr, fresh.failureLog)].filter(Boolean).join('\n\n'))
      } catch { setResult(undefined) } finally { setBusy(false) }
    }}>{pullLabel(pr)} · {t('让 Agent 修复')}</button>
  }
  const { label, detail } = landedText(result.status)
  return <div className="space-y-1 px-3 py-2">
    <p className="text-sm font-medium">{result.status.linked ? t('独立工作区') : t('项目')} · {label}</p>
    <p className="text-xs wrap-anywhere text-qn-muted">{detail}</p>
    {pr && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url) &&
      <button className="text-left text-sm wrap-anywhere text-qn-muted" onClick={() => {
        if (window.QnNative) window.location.assign(pr.url)
        else window.open(pr.url, '_blank', 'noopener,noreferrer')
      }}>{pullLabel(pr)} · {pullDetail(info!)}</button>}
  </div>
}
