import { useEffect, useId, useRef, useState } from 'react'
import { Gauge } from 'lucide-react'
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

/** 占用偏高时的颜色；低于 70% 或尚无读数时返回 undefined，底栏不显示该项数值。 */
function highUsageClass(percent: number | null): string | undefined {
  if (percent === null || percent < 70) return undefined
  return percent >= 90 ? 'text-qn-danger' : 'text-qn-warn'
}

/** 底栏资源占用：平时只留图标，CPU 或内存偏高时才显示对应数值并变色，点开资源面板。 */
export function TargetMetrics({ targetId }: { targetId: string }) {
  const [metrics, setMetrics] = useState<Metrics | null>(null)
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

  if (!metrics) return null
  const { cpuThreads, cpuUsage, memoryUsed, memoryTotal } = metrics
  const memoryPercent = 100 * memoryUsed / memoryTotal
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
  const cpuHigh = highUsageClass(cpuUsage)
  const memoryHigh = highUsageClass(memoryPercent)
  const iconTone = highUsageClass(Math.max(cpuUsage ?? 0, memoryPercent)) ?? ''

  // 数值平时不在底栏显示，悬停提示和读屏说明始终给出完整读数。
  const summary = [
    cpuThreads > 0 ? t('CPU 占用率 {percent} · {count} 个逻辑核心', { percent: cpuPercent, count: cpuThreads })
      : t('CPU 占用率 {percent}', { percent: cpuPercent }),
    t('内存已用 {capacity} · {percent}', { capacity, percent: memoryPercentLabel }),
  ].join('\n')

  return (
    <span className="flex shrink-0 items-baseline">
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          {/* 图标与数值同为资源面板入口：点开查看各终端、Agent 与 QingCode 自身的占用。 */}
          <button type="button" aria-label={t('查看资源占用')} aria-description={summary} data-qn-tip={summary}
            className="-my-0.5 flex items-baseline gap-2 whitespace-nowrap rounded-md px-1 py-0.5 text-ui-xs text-qn-muted tabular-nums hover:bg-qn-hover data-[state=open]:bg-qn-hover">
            {/* 零宽字符撑出文字基线，只剩图标时仍与同行的主机名和分支对齐。 */}
            <span className="inline-flex items-baseline before:content-['\200b']">
              <Gauge size={13} className={`shrink-0 self-center ${iconTone}`} aria-hidden />
            </span>
            {cpuHigh && <span className="inline-flex items-baseline gap-1">
              CPU <span className={`min-w-[6ch] ${cpuHigh}`}>{cpuPercent}</span>
            </span>}
            {memoryHigh && <span>
              {t('内存')}{' '}
              <span className={memoryHigh}>
                <span className="@max-[26rem]:hidden">
                  <span className="inline-block text-right" style={{ minWidth: usedWidth }}>{size(memoryUsed)}</span>
                  /{total} {unit}
                </span>
                <span className="hidden text-right @max-[26rem]:inline-block" style={{ minWidth: '6ch' }}>{memoryPercentLabel}</span>
              </span>
            </span>}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" side="top" aria-labelledby={titleId}
          className="flex max-h-[min(560px,var(--radix-popover-content-available-height))] w-[26rem] max-w-[calc(100vw-16px)] flex-col overflow-hidden">
          {open && <ResourcePanel targetId={targetId} local={targetId === 'local'} titleId={titleId} refreshSeconds={refreshSeconds} fallbackCpuUsage={cpuUsage} />}
        </PopoverContent>
      </PopoverRoot>
    </span>
  )
}
