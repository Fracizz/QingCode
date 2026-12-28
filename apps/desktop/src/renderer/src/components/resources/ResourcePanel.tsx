import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, RefreshCw, X } from 'lucide-react'
import { t, translateMessage } from '@qn/codex-client'
import type { ProcessUsage, SystemProcessesResult, TermInfo } from '@qn/protocol'
import { DEFAULT_RESOURCE_REFRESH_SECONDS, type AppMetrics } from '../../../../shared/backendApi'
import { BackendCallError, call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useProjects, projectListOf } from '../../store/projects'
import { endAgentTerminal } from '../../features/terminal/agentConversation'
import { useAgentTerminalTitles } from '../../features/terminal/agentTerminals'
import { serverCall } from '../../features/workspace/serverCall'
import { AgentIcon } from '../AgentIcon'
import { Collapse } from '../Collapse'
import { IconButton } from '../ui'
import { diskCapacity, type DiskReading } from './diskModel'
import { buildResourceView, formatCpu, formatFrequency, formatMemory, type ResourceGroup, type ResourceRow } from './resourceModel'
import type { UsageSample } from './usageHistory'
import { UsageTrendLine } from './UsageTrendLine'

type Snapshot = { processes: SystemProcessesResult; app: AppMetrics | null; terminals: TermInfo[] }

const SEGMENTS = [
  { key: 'qingcode', label: () => 'QingCode', dot: 'bg-qn-accent', align: 'justify-start text-left' },
  { key: 'agents', label: () => t('智能体'), dot: 'bg-qn-ok', align: 'justify-center text-center' },
  { key: 'terminals', label: () => t('其他终端'), dot: 'bg-qn-dim', align: 'justify-end text-right' },
] as const

function Usage({ usage, strong = false }: { usage: ProcessUsage; strong?: boolean }) {
  return (
    <>
      <span className={`w-14 shrink-0 text-right ${strong ? 'text-qn-text' : 'text-qn-muted'}`}>{formatCpu(usage.cpu)}</span>
      <span className={`w-20 shrink-0 text-right ${strong ? 'text-qn-text' : 'text-qn-muted'}`}>{formatMemory(usage.memory)}</span>
    </>
  )
}

function TerminalRow({ row, ending, onEnd }: { row: ResourceRow; ending: boolean; onEnd: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false)
  return (
    <li className="group/row flex h-7 items-center gap-2 rounded-md pl-7 pr-1 hover:bg-qn-hover">
      {row.agent
        ? <AgentIcon agent={row.agent} size={12} />
        : <span className="size-1.5 shrink-0 rounded-full bg-qn-dim" aria-hidden />}
      <span className="min-w-0 flex-1 truncate text-qn-text" data-qn-tip={row.label}>{row.label}</span>
      {confirming ? (
        <span className="flex shrink-0 items-center gap-1">
          <button type="button" className="qn-button-subtle qn-button-xs" disabled={ending} onClick={() => setConfirming(false)}>{t('取消')}</button>
          <button type="button" autoFocus className="qn-button qn-button-xs qn-button-danger" disabled={ending}
            onClick={() => void onEnd().finally(() => setConfirming(false))}>
            {ending ? t('正在结束…') : t('结束终端')}
          </button>
        </span>
      ) : (
        <>
          <Usage usage={row.usage} />
          {row.termId && (
            <IconButton size="sm" danger label={t('结束「{name}」', { name: row.label })}
              className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
              onClick={() => setConfirming(true)}>
              <X size={13} aria-hidden />
            </IconButton>
          )}
        </>
      )}
    </li>
  )
}

function Group({ group, expanded, onToggle, endingId, onEnd }: {
  group: ResourceGroup
  expanded: boolean
  onToggle: () => void
  endingId: string | null
  onEnd: (row: ResourceRow) => Promise<void>
}) {
  return (
    <li>
      <button type="button" aria-expanded={expanded} onClick={onToggle}
        className="flex h-7 w-full items-center gap-1.5 rounded-md pl-1 pr-8 text-left hover:bg-qn-hover">
        <ChevronRight size={13} className={`shrink-0 text-qn-muted transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-qn-text" data-qn-tip={group.path}>{group.label}</span>
        <Usage usage={group.usage} strong />
      </button>
      <Collapse open={expanded}>
        <ul>
          {group.rows.map((row) => row.kind === 'terminal' ? (
            <TerminalRow key={row.key} row={row} ending={endingId === row.termId} onEnd={() => onEnd(row)} />
          ) : (
            <li key={row.key} className="flex h-7 items-center gap-2 rounded-md pl-7 pr-8">
              {row.agent
                ? <AgentIcon agent={row.agent} size={12} />
                : <span className="size-1.5 shrink-0 rounded-full bg-qn-accent" aria-hidden />}
              <span className="min-w-0 flex-1 truncate text-qn-text">{row.label}</span>
              <Usage usage={row.usage} />
            </li>
          ))}
        </ul>
      </Collapse>
    </li>
  )
}

function DiskSection({ disks }: { disks: readonly DiskReading[] }) {
  if (!disks.length) return null
  return (
    <section aria-label={t('磁盘')} className="space-y-1.5 border-b border-qn-card-divider px-4 py-2 tabular-nums">
      <div className="flex items-baseline justify-between">
        <span className="font-medium text-qn-text">{t('磁盘')}</span>
        <span className="text-ui-xs text-qn-muted">{t('已用 / 总量')}</span>
      </div>
      {disks.map((disk) => (
        <div key={disk.path} className="flex items-center gap-2">
          <span className="min-w-10 flex-1 truncate" data-qn-tip={disk.path}>{disk.path}</span>
          <div className="h-1.5 w-16 overflow-hidden rounded-full bg-qn-fg/[0.08]" aria-hidden>
            <div className={`h-full rounded-full ${disk.warning ? 'bg-qn-warn' : 'bg-qn-accent'}`} style={{ width: `${disk.percent}%` }} />
          </div>
          <span className={`w-14 shrink-0 text-right ${disk.warning ? 'text-qn-warn' : 'text-qn-text'}`}>{disk.label}</span>
          <span className="w-40 shrink-0 text-right text-qn-muted">{diskCapacity(disk)}</span>
        </div>
      ))}
    </section>
  )
}

/**
 * 底栏资源胶囊展开的面板：目标机上 QingCode、Agent 与终端各占多少 CPU 和内存，可结束终端。
 * 本机目标另含桌面应用自身的进程。只在面板打开且窗口可见时按设置的间隔采样，标题栏显示下次刷新的倒计时。
 */
export function ResourcePanel({
  targetId, local, titleId, refreshSeconds = DEFAULT_RESOURCE_REFRESH_SECONDS,
  fallbackCpuUsage = null, history = [], disks = [], onRefreshMetrics,
}: {
  targetId: string
  local: boolean
  titleId: string
  /** 采样间隔（秒），与底栏资源胶囊共用设置。 */
  refreshSeconds?: number
  /** 底栏最近一次整机 CPU 占用率；面板首次采样没有基线时先用它，不另发请求。 */
  fallbackCpuUsage?: number | null
  /** 底栏累计的整机占用采样，用来画走势。 */
  history?: readonly UsageSample[]
  /** 磁盘与底栏共用采样，手动刷新时一并更新。 */
  disks?: readonly DiskReading[]
  onRefreshMetrics?: () => void
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [outdated, setOutdated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ qingcode: true })
  const [endingId, setEndingId] = useState<string | null>(null)
  const projects = useProjects((state) => projectListOf(state, targetId).projects)
  const titles = useAgentTerminalTitles(targetId)
  // 下次采样的时间点；null 表示正在读取、窗口隐藏或已停止轮询，不显示倒计时。
  const [nextAt, setNextAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const pollMs = useRef(refreshSeconds * 1000)
  useEffect(() => { pollMs.current = refreshSeconds * 1000 }, [refreshSeconds])

  useEffect(() => {
    if (nextAt === null) return
    // 每秒走一次倒计时，只重绘面板标题行的数字。
    setNow(Date.now())
    const ticker = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(ticker)
  }, [nextAt])

  useEffect(() => {
    let stopped = false
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      clearTimeout(timer)
      if (stopped || document.hidden || inFlight) {
        if (!stopped && document.hidden) setNextAt(null)
        return
      }
      inFlight = true
      setLoading(true)
      setNextAt(null)
      try {
        const [processes, app, list] = await Promise.all([
          call('server.req', { targetId, method: 'system.processes' }) as Promise<SystemProcessesResult>,
          // 应用自身的进程只在本机目标显示；读取失败不影响目标机数据。
          local ? call('app.metrics').catch(() => null) : Promise.resolve(null),
          serverCall(targetId, 'term.list', {}).then((value) => value.terminals).catch(() => [] as TermInfo[]),
        ])
        if (stopped) return
        setSnapshot({ processes, app, terminals: list })
        setError(null)
      } catch (err) {
        if (stopped) return
        if (err instanceof BackendCallError && err.code === 'method') {
          // 旧目标服务没有进程明细，不再轮询。
          setOutdated(true)
          setNextAt(null)
          stopped = true
          return
        }
        setError(translateMessage(friendlyError(err, t('读取资源占用失败'))))
      } finally {
        inFlight = false
        if (!stopped) {
          setLoading(false)
          if (!document.hidden) {
            const delay = pollMs.current
            timer = setTimeout(() => void refresh(), delay)
            setNextAt(Date.now() + delay)
          }
        }
      }
    }
    const onVisibility = () => void refresh()
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()
    return () => {
      stopped = true
      clearTimeout(timer)
      setNextAt(null)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [targetId, local, revision])

  const view = useMemo(() => snapshot && buildResourceView({
    processes: snapshot.processes, app: snapshot.app, terminals: snapshot.terminals, projects, titles,
  }), [snapshot, projects, titles])

  const endTerminal = useCallback(async (row: ResourceRow) => {
    if (!row.termId) return
    setEndingId(row.termId)
    try {
      await endAgentTerminal(targetId, row.termId)
      setError(null)
      setRevision((value) => value + 1)
    } catch (err) {
      setError(translateMessage(friendlyError(err, t('结束终端失败'))))
    } finally {
      setEndingId(null)
    }
  }, [targetId])

  const summary = view?.summary
  const total = summary ? summary.qingcode + summary.agents + summary.terminals : 0
  const processes = snapshot?.processes
  const memoryLabel = processes?.memoryMetric === 'working-set' ? t('内存（工作集）') : t('内存（常驻）')
  const countdown = nextAt === null ? null : Math.max(1, Math.ceil((nextAt - now) / 1000))

  return (
    <div className="flex min-h-0 flex-col text-ui-sm">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <h2 id={titleId} className="flex-1 font-semibold">{t('资源占用')}</h2>
        {countdown !== null && !outdated && (
          <span className="text-ui-xs tabular-nums text-qn-muted" aria-live="off">{t('{count} 秒后刷新', { count: countdown })}</span>
        )}
        <IconButton size="sm" label={t('刷新')} disabled={loading || outdated} onClick={() => {
          onRefreshMetrics?.()
          setRevision((value) => value + 1)
        }}>
          <RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden />
        </IconButton>
      </div>
      <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain">
        {view && processes && !outdated && (
          <>
            <section aria-label="CPU" className="shrink-0 space-y-1.5 px-4 pb-2 tabular-nums">
              <div className="flex items-baseline justify-between">
                <span className="font-medium text-qn-text">CPU</span>
                <span className="text-qn-muted">
                  <span className="text-qn-text">{formatCpu(processes.cpuUsage ?? fallbackCpuUsage)}</span>
                  {processes.cpuThreads > 0 && <> · <span data-qn-tip={t('{count} 个逻辑核心', { count: processes.cpuThreads })}>{t('{count} 核', { count: processes.cpuThreads })}</span></>}
                  {/* 旧目标服务或读不到频率的平台只显示占用率和核心数。 */}
                  {processes.cpuFrequencyMhz ? <> · <span data-qn-tip={t('各核心当前频率的平均值')}>{formatFrequency(processes.cpuFrequencyMhz)}</span></> : null}
                </span>
              </div>
              <UsageTrendLine samples={history} metric="cpu" label="CPU" />
            </section>
            <section aria-label={t('内存')} className="shrink-0 space-y-2 border-b border-qn-card-divider px-4 pb-3 tabular-nums">
              <div className="flex items-baseline justify-between">
                <span className="font-medium text-qn-text">{t('内存')}</span>
                <span className="text-qn-muted">
                  <span className="text-qn-text">{formatMemory(processes.memoryUsed)}</span> / {formatMemory(processes.memoryTotal)}
                </span>
              </div>
              <UsageTrendLine samples={history} metric="memory" label={t('内存')} />
              <div className="grid grid-cols-3 gap-2">
                {SEGMENTS.map((segment) => (
                  <div key={segment.key} className={segment.align}>
                    <div className={`flex items-center gap-1.5 text-qn-muted ${segment.align}`}>
                      <span className={`size-2 rounded-full ${segment.dot}`} aria-hidden />
                      {segment.label()}
                    </div>
                    <div className="text-qn-text">{formatMemory(summary![segment.key])}</div>
                  </div>
                ))}
              </div>
              <div className="flex h-1.5 overflow-hidden rounded-full bg-qn-fg/[0.08]" aria-hidden>
                {total > 0 && SEGMENTS.map((segment) => (
                  <span key={segment.key} className={segment.dot} style={{ width: `${100 * summary![segment.key] / total}%` }} />
                ))}
              </div>
            </section>
          </>
        )}
        <DiskSection disks={disks} />
        {outdated ? (
          <p className="px-4 pb-4 pt-2 text-qn-muted">{t('目标服务版本较旧，升级后可查看进程明细。')}</p>
        ) : !view || !processes ? (
          <p className="px-4 pb-4 pt-2 text-qn-muted">{error ?? t('正在读取…')}</p>
        ) : (
          <>
            <div className="sticky top-0 z-10 flex items-center gap-2 bg-qn-float px-4 py-1.5 text-ui-xs text-qn-muted">
              <span className="flex-1">{t('名称')}</span>
              <span className="w-14 text-right">CPU</span>
              {/* 列宽只容得下「内存」，统计口径（工作集/常驻）放进提示，避免表头折行。 */}
              <span className="w-20 whitespace-nowrap text-right" data-qn-tip={memoryLabel}>{t('内存')}</span>
              <span className="w-6" aria-hidden />
            </div>
            {error && <p role="alert" className="px-4 pb-1 text-qn-danger">{error}</p>}
            <ul className="px-3 pb-3 tabular-nums">
              {view.groups.map((group) => (
                <Group key={group.key} group={group} expanded={!collapsed[group.key]} endingId={endingId}
                  onToggle={() => setCollapsed((value) => ({ ...value, [group.key]: !value[group.key] }))}
                  onEnd={endTerminal} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
