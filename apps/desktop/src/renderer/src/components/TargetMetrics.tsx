import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import type { ServerResult } from '@qn/protocol'
import { BackendCallError, call } from '../lib/backend'
import { useSetting } from '../features/settings/settingsStore'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { ResourcePanel } from './resources/ResourcePanel'

type Metrics = ServerResult<'system.metrics'>

function parseMetrics(result: unknown): Metrics | null {
  if (!result || typeof result !== 'object') return null
  const { cpuThreads, cpuUsage, memoryUsed, memoryTotal } = result as Partial<Metrics>
  if (typeof cpuThreads !== 'number' || !Number.isSafeInteger(cpuThreads) || cpuThreads < 0 ||
      (cpuUsage !== null && (typeof cpuUsage !== 'number' || !Number.isFinite(cpuUsage) || cpuUsage < 0 || cpuUsage > 100)) ||
      typeof memoryUsed !== 'number' || !Number.isSafeInteger(memoryUsed) ||
      typeof memoryTotal !== 'number' || !Number.isSafeInteger(memoryTotal) ||
      memoryTotal <= 0 || memoryUsed < 0 || memoryUsed > memoryTotal) return null
  return { cpuThreads, cpuUsage, memoryUsed, memoryTotal }
}

function usageClass(percent: number | null): string {
  if (percent === null) return 'text-qn-muted'
  if (percent >= 90) return 'text-qn-danger'
  if (percent >= 70) return 'text-qn-warn'
  return 'text-qn-text'
}

const memoryPercentOf = ({ memoryUsed, memoryTotal }: Metrics) => 100 * memoryUsed / memoryTotal
/** 达到 70% 才在底栏直接显示数值，回落到 60% 以下再收起，避免在阈值附近反复出现和消失。 */
const isHigh = (metrics: Metrics, shown: boolean) =>
  Math.max(metrics.cpuUsage ?? 0, memoryPercentOf(metrics)) >= (shown ? 60 : 70)

/** 底栏主机名：悬停显示 CPU 与内存，点开资源面板；占用偏高时在名称后直接显示数值。 */
export function TargetMetrics({ targetId, name, tip, children }: {
  targetId: string
  name: string
  tip: string
  children: ReactNode
}) {
  const [{ metrics, high }, setSample] = useState<{ metrics: Metrics | null; high: boolean }>({ metrics: null, high: false })
  const setMetrics = (next: Metrics | null) =>
    setSample((previous) => ({ metrics: next, high: next !== null && isHigh(next, previous.high) }))
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const refreshSeconds = useSetting((settings) => settings.general.resourceRefreshSeconds)
  // 间隔放在 ref 里：改设置只影响下一次排程，不重启轮询，也不清空已显示的数值。
  const pollMs = useRef(refreshSeconds * 1000)
  useEffect(() => { pollMs.current = refreshSeconds * 1000 }, [refreshSeconds])

  useEffect(() => {
    // 切换目标时旧目标的数值不能沿用。
    setMetrics(null)
    let stopped = false
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function refresh() {
      clearTimeout(timer)
      if (stopped || document.hidden || inFlight) return
      inFlight = true
      try {
        const result = await call('server.req', { targetId, method: 'system.metrics' })
        if (!stopped) setMetrics(parseMetrics(result))
      } catch (err) {
        // 旧 daemon 没有这个方法，重连或回到对话后再探测。
        if (err instanceof BackendCallError && err.code === 'method') {
          if (!stopped) setMetrics(null)
          stopped = true
        }
        // 偶发失败保留上一次数值，避免整块消失又出现造成闪动。
      } finally {
        inFlight = false
        if (!stopped && !document.hidden) timer = setTimeout(refresh, pollMs.current)
      }
    }

    const onVisibility = () => void refresh()
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [targetId])

  if (!metrics) return <span className="flex min-w-0" data-qn-tip={tip}>{children}</span>
  const { cpuThreads, cpuUsage, memoryUsed, memoryTotal } = metrics
  const memoryPercent = memoryPercentOf(metrics)
  // 已用和总量统一使用同一个单位，便于直接比较。
  const unit = memoryTotal >= 1024 ** 3 ? 'GiB' : 'MiB'
  const scale = unit === 'GiB' ? 1024 ** 3 : 1024 ** 2
  const size = (bytes: number) => (bytes / scale).toFixed(1).replace(/\.0$/, '')
  const total = size(memoryTotal)
  const capacity = `${size(memoryUsed)}/${total} ${unit}`
  // 数值宽度随读数变化，按最长形态预留宽度并右对齐，避免整行左右跳动。
  // 已用最长为「总量整数位 + 一位小数」，如总量 32 时为 31.9。
  const usedWidth = `${total.split('.')[0]!.length + 2}ch`
  const cpuPercent = cpuUsage === null ? '—' : `${cpuUsage.toFixed(1)}%`
  const memoryPercentLabel = `${memoryPercent.toFixed(1)}%`

  const cpuLabel = cpuThreads > 0 ? t('CPU 占用率 · {count} 个逻辑核心', { count: cpuThreads }) : t('CPU 占用率')
  const memoryLabel = t('内存已用 {capacity} · {percent}', { capacity, percent: memoryPercentLabel })

  return (
    <span className="flex min-w-0 items-baseline">
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          {/* 主机名即资源面板入口：点开查看各终端、Agent 与 QingCode 自身的占用。 */}
          <button type="button" aria-label={`${name} · ${t('查看资源占用')}`} data-qn-tip={`${tip}\n${cpuLabel} · ${cpuPercent}\n${memoryLabel}`}
            className="-mx-1 -my-0.5 flex min-w-0 items-baseline gap-2 whitespace-nowrap rounded-md px-1 py-0.5 text-ui-xs text-qn-muted tabular-nums hover:bg-qn-hover data-[state=open]:bg-qn-hover">
            {children}
            {high && (
              <>
                <span className="inline-flex shrink-0 items-baseline gap-1">
                  CPU <span className={`min-w-[6ch] ${usageClass(cpuUsage)}`}>{cpuPercent}</span>
                </span>
                <span className="shrink-0">
                  {t('内存')}{' '}
                  <span className={usageClass(memoryPercent)}>
                    <span className="@max-[26rem]:hidden">
                      <span className="inline-block text-right" style={{ minWidth: usedWidth }}>{size(memoryUsed)}</span>
                      /{total} {unit}
                    </span>
                    <span className="hidden text-right @max-[26rem]:inline-block" style={{ minWidth: '6ch' }}>{memoryPercentLabel}</span>
                  </span>
                </span>
              </>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" aria-labelledby={titleId}
          className="flex max-h-[min(560px,var(--radix-popover-content-available-height))] w-[26rem] max-w-[calc(100vw-16px)] flex-col overflow-hidden">
          {open && <ResourcePanel targetId={targetId} local={targetId === 'local'} titleId={titleId} refreshSeconds={refreshSeconds} />}
        </PopoverContent>
      </PopoverRoot>
    </span>
  )
}
