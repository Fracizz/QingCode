import { agentLabel, searchAddress, searchJump, t, type ContentHit, type ContentPage, type ContentQuery } from '@qn/codex-client'
import { useEffect, useMemo, useRef, useState } from 'react'

type Project = { targetId: string; id: string; name: string; path: string; trusted?: boolean; hidden?: boolean }
type Target = { id: string; name: string; ready: boolean; supported: boolean }
type Progress = { scanned: number; total: number; done: boolean; limited?: boolean; failed?: boolean }
type Request = { method: 'thread.search'; params: ContentQuery } | { method: 'thread.search.cancel'; params: { searchId: string } }
type Row = { hit: ContentHit; targetId: string }
type Scope = 'project' | 'target' | 'all'

function excerptPattern(query: string) {
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))]
  const literals = terms.sort((a, b) => b.length - a.length).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return literals.length ? new RegExp(`(${literals.join('|')})`, 'iu') : null
}

function excerpt(snippet: string, pattern: RegExp | null) {
  if (!pattern) return snippet
  const parts = snippet.split(pattern)
  // 窄侧栏优先留出命中位置，跳转仍使用服务端原始片段。
  const before = Array.from(parts[0]!)
  if (parts.length > 1 && before.length > 18) {
    const context = before.slice(-14).join('').replace(/^[\w-]+\s+/, '')
    parts[0] = '…' + context.trimStart()
  }
  return parts.map((part, index) => index % 2
    ? <mark key={index} className="rounded-sm bg-qn-accent/25 font-semibold text-qn-text">{part}</mark>
    : part)
}

/** 两端共用查询、取消和逐目标进度。项目清单或查询变化才重新请求。 */
export function ContentResults<P extends Project>({ desktop, targets, projects, selectedTargetId, selectedProjectId, query, rpc, title, open }: {
  desktop: string | null
  targets: Target[]
  projects: P[]
  selectedTargetId: string | null
  selectedProjectId: string | null
  query: string
  rpc: (targetId: string, request: Request) => Promise<unknown>
  title?: (project: P, hit: ContentHit) => string | undefined
  open: (project: P, hit: ContentHit) => Promise<void>
}) {
  const available = projects.filter((p) => p.trusted && !p.hidden)
  const current = available.find((p) => p.id === selectedProjectId && p.targetId === selectedTargetId)
  const [scope, setScope] = useState<Scope>(current ? 'project' : selectedTargetId ? 'target' : 'all')
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const [rows, setRows] = useState<Row[]>([])
  const [confirm, setConfirm] = useState<Row>()
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const pattern = useMemo(() => excerptPattern(query), [query])
  const selected = targets.filter((target) => scope === 'all' || target.id === selectedTargetId)
  const batches = selected.flatMap(({ id, ready, supported }) => {
    const cwds = available.filter((p) => p.targetId === id && (scope !== 'project' || p === current)).map((p) => p.path)
    return ready && supported && cwds.length ? [{ id, cwds }] : []
  })
  const key = JSON.stringify([desktop, query, batches])
  const request = useRef(rpc)
  request.current = rpc
  useEffect(() => {
    setRows([])
    setConfirm(undefined)
    setProgress({})
    setFailed(false)
    if (!query.trim()) return
    const send = request.current
    let active = true
    const cancels = new Set<() => void>()
    const timer = setTimeout(() => {
      for (const { id, cwds } of batches) {
        const searchId = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
        const cancel = () => void send(id, { method: 'thread.search.cancel', params: { searchId } }).catch(() => {})
        cancels.add(cancel)
        void (async () => {
          let next = false
          while (active) {
            const page = await send(id, { method: 'thread.search', params: { query, cwds, searchId, next } }) as ContentPage
            if (!active) return
            const { hits, ...info } = page
            setProgress((old) => ({ ...old, [id]: info }))
            if (hits.length) setRows((old) => [...old, ...hits.map((hit) => ({ targetId: id, hit }))])
            if (page.done) break
            next = true
          }
        })().catch(() => {
          cancel()
          if (active) setProgress((old) => ({ ...old, [id]: { scanned: 0, total: 0, done: true, failed: true } }))
        }).finally(() => cancels.delete(cancel))
      }
    }, 300)
    return () => {
      active = false
      clearTimeout(timer)
      for (const cancel of cancels) cancel()
    }
  }, [key])

  const choose = async (project: P, row: Row) => {
    if (opening) return
    if (row.hit.archived && confirm !== row) { setConfirm(row); return }
    setOpening(true)
    setFailed(false)
    const hit = row.hit
    const jump = { key: searchAddress(desktop, project.targetId, hit.agent, hit.threadId), hit }
    searchJump.set(jump)
    try {
      await open(project, { ...hit, title: title?.(project, hit) || hit.title })
    } catch {
      if (searchJump.get() === jump) searchJump.set()
      setFailed(true)
    } finally { setOpening(false) }
  }

  return <div className="qn-content-results min-w-0 px-2 py-1 text-qn-text">
    <div className="qn-segment flex w-full gap-1" role="group" aria-label={t('正文搜索范围')}>
      {([['project', t('本项目')], ['target', t('本主机')], ['all', t('所有主机')]] as const).map(([value, label]) =>
        <button key={value} type="button" className="qn-button-subtle qn-button-sm flex-1" aria-pressed={scope === value}
          disabled={value === 'project' ? !current : value === 'target' && !selectedTargetId} onClick={() => setScope(value)}>{label}</button>)}
    </div>
    <div className="py-1 text-xs text-qn-muted" role="status">
      {selected.map(({ id, name, ready, supported }) => {
        const state = progress[id]
        const label = !ready ? t('离线，未搜索') : !supported ? t('目标版本不支持正文搜索')
          : !batches.some((batch) => batch.id === id) ? t('没有可搜索的已信任项目')
            : state?.failed ? t('正文搜索失败') : !state ? t('正在搜索…')
              : [state.scanned + '/' + state.total, state.limited ? t('仅显示部分结果') : state.done ? '' : '…'].join(' ')
        return <div className="truncate" key={id}>{scope === 'project' && current ? current.name : name} · {label}</div>
      })}
      {failed && <p>{t('无法打开这条搜索结果')}</p>}
      {!rows.length && batches.length > 0 && batches.every(({ id }) => progress[id]?.done && !progress[id]?.failed) && t('没有匹配结果')}
    </div>
    {rows.map((row, index) => {
      const { hit, targetId } = row
      const project = available.find((p) => p.targetId === targetId && p.path === hit.cwd)
      if (!project) return null
      const name = title?.(project, hit) || hit.title
      const source = [targets.find((target) => target.id === targetId)?.name, project.name].filter(Boolean).join(' · ')
      const date = new Date(hit.updatedAt)
      return <button type="button" data-search-result key={index} disabled={opening}
        className="mt-1.5 block w-full rounded-lg bg-qn-hover px-3 py-2.5 text-left hover:bg-qn-active focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
        data-qn-tip={`${name}\n${source} · ${date.toLocaleString()}`}
        onClick={() => void choose(project, row)}>
        <span className="flex items-center justify-between gap-2 text-sm font-semibold">
          <span className="truncate">{name}</span>
          {hit.archived && <span className="shrink-0 rounded bg-qn-muted/15 px-1.5 text-xs leading-5 font-normal text-qn-text">{t('已归档')}</span>}
        </span>
        <span className="mt-1 line-clamp-2 text-[length:var(--qn-session-detail-font-size,14px)] leading-5 wrap-anywhere text-qn-text">{excerpt(hit.snippet, pattern)}</span>
        <span className="mt-1.5 flex items-baseline gap-2 text-xs text-qn-muted">
          <span className="shrink-0">{agentLabel(hit.agent)} ·</span>
          <span className="min-w-0 flex-1 truncate">{source}</span>
          <span className="shrink-0 tabular-nums">{date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</span>
        </span>
        {confirm === row && <span className="mt-2 block rounded-md bg-qn-accent/15 px-2 py-1 text-sm font-medium">{t('再次点按将恢复归档并打开对话')}</span>}
      </button>
    })}
  </div>
}
