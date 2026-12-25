import { Children, useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronRight, X } from 'lucide-react'
import { AGENT_CAPABILITIES, contextSpeed, contextUsageDetails, formatContextWindowTokens, formatTokenCount, t, tokenSpeedDetails, type AgentKind, type CodexRpcLike, type TerminalChatState, type ThreadView } from '@qn/codex-client'
import { createUseContextBreakdown } from '@qn/codex-client/browser/context-breakdown'
import { cn } from '../lib/cn'
import { ContextBreakdownSection } from './ContextBreakdown'
import { ContextRing } from './ModelPicker'
import { PopoverAnchor, PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { IconButton } from './ui'

type UsageSource = {
  agent: AgentKind; thread?: ThreadView; terminal?: TerminalChatState
  /** 有连接时可读取占用构成，终端聊天不提供。 */
  rpc?: CodexRpcLike
}
const useContextBreakdown = createUseContextBreakdown({ useEffect, useState })

export function ContextUsagePopover({ agent, thread, terminal, rpc, interactive = true, open, onOpenChange, children }: UsageSource & {
  interactive?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children?: ReactNode
}) {
  const titleId = useId()
  const tokenUsage = terminal ? terminal.tokenUsage : thread?.tokenUsage
  const speed = terminal ? undefined : contextSpeed(thread)
  return (
    <PopoverRoot open={open} onOpenChange={onOpenChange}>
      {speed?.active && speed.value && <span className="hidden text-ui-sm tabular-nums text-qn-muted @min-[30rem]:inline"
        data-qn-tip={speed.title} aria-label={`${speed.title} ${speed.value}`}>{speed.value}</span>}
      {interactive ? (
        <PopoverTrigger asChild><ContextRing agent={agent} tokenUsage={tokenUsage} speed={speed} /></PopoverTrigger>
      ) : (
        <>
          {open && <PopoverAnchor asChild><span aria-hidden className="w-0 self-stretch" /></PopoverAnchor>}
          <ContextRing agent={agent} tokenUsage={tokenUsage} speed={speed} />
        </>
      )}
      <PopoverContent
        side="top"
        align="end"
        aria-labelledby={titleId}
        onOpenAutoFocus={interactive ? undefined : (event) => event.preventDefault()}
        className="qn-chat-float flex max-h-(--radix-popover-content-available-height) w-[min(368px,calc(100vw-32px))] flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pb-1 pt-2">
          <h2 id={titleId} className="text-ui-sm font-semibold">{t('对话用量')}</h2>
          <PopoverClose asChild><IconButton label={t('关闭')} tooltip={false} size="sm"><X size={14} /></IconButton></PopoverClose>
        </div>
        <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain px-3 pb-2 pt-1">
          <ContextUsageDetails thread={thread} agent={agent} terminal={terminal} rpc={rpc} />
        </div>
        {children}
      </PopoverContent>
    </PopoverRoot>
  )
}

/** 共用用量面板的压缩操作；排队、附带指示和实际提交由会话能力决定。 */
export function ContextCompactAction({ blocked, willQueue, compacting, onConfirm, children }: {
  blocked?: string | null
  willQueue?: boolean
  compacting?: boolean
  onConfirm: () => void
  children?: ReactNode
}) {
  return (
    <div className="shrink-0 border-t border-qn-border px-3 py-2">
      {children}
      <div className="flex items-center justify-between gap-2.5">
        <p className="min-w-0 text-ui-xs leading-4 text-qn-muted">{blocked ?? (willQueue ? t('当前一轮和已排队的内容处理完后开始压缩。')
          : t('压缩会总结较早的对话，让后续回复使用更短的上下文。账号已用额度不会恢复。'))}</p>
        <PopoverClose asChild>
          <button type="button" className="qn-button qn-button-sm shrink-0" disabled={!!blocked} onClick={onConfirm}>
            {compacting ? t('正在压缩对话…') : willQueue ? t('排队压缩') : t('压缩对话')}
          </button>
        </PopoverClose>
      </div>
    </div>
  )
}

function UsageGroup({ title, value, children }: { title: string; value?: string; children?: ReactNode }) {
  const heading = <>
    <h3 className="font-medium">{title}</h3>
    {value && <span className="ms-auto text-ui-xs tabular-nums text-qn-muted">{value}</span>}
  </>
  if (!Children.toArray(children).length) return <div className="flex items-baseline gap-2">{heading}</div>
  return <details className="qn-details group/usage">
    <summary className="flex min-h-6 list-none items-center gap-2 rounded-md hover:bg-qn-hover [&::-webkit-details-marker]:hidden">
      {heading}
      <ChevronRight size={14} aria-hidden className={cn('shrink-0 text-qn-muted transition-transform group-open/usage:rotate-90', !value && 'ms-auto')} />
    </summary>
    <div className="space-y-1 pt-1">{children}</div>
  </details>
}

export function ContextUsageDetails({ thread, agent, terminal, rpc }: UsageSource) {
  const sdkBreakdown = useContextBreakdown(AGENT_CAPABILITIES[agent].contextBreakdown && !terminal ? rpc : undefined, thread?.id, thread?.tokenUsage)
  const { overview, recent, session, tools, loadedTools, composition } = contextUsageDetails(
    terminal ? terminal.tokenUsage : thread?.tokenUsage, agent, thread, terminal, sdkBreakdown,
  )
  const breakdown = sdkBreakdown?.used.length ? sdkBreakdown : composition
  const speed = terminal ? undefined : contextSpeed(thread)
  const speedRows = speed ? tokenSpeedDetails(speed.sample, 'usage') : []
  const percent = overview?.percent ?? 0
  return (
    <div className="space-y-2.5 text-ui-sm leading-[1.35]">
      {overview && (
        <section className="space-y-1.5" aria-label={t('上下文占用')}>
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="font-medium">{t('上下文占用')}
              <span className="ml-2 text-ui-xs font-normal text-qn-muted">tokens</span>
              {overview.estimated && <span className="ml-2 text-ui-xs font-normal text-qn-muted">{t('估算')}</span>}
            </h3>
            <span className={cn('font-semibold tabular-nums', percent >= 90 ? 'text-qn-quota-danger'
              : percent >= 75 ? 'text-qn-quota-warn' : 'text-qn-text')}>{percent}%</span>
          </div>
          <div className="relative h-1 rounded-full bg-qn-border-strong" role="progressbar"
            aria-label={t('上下文占用')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className={cn('h-full rounded-full', percent >= 90 ? 'bg-qn-danger' : percent >= 75 ? 'bg-qn-warn' : 'bg-qn-accent')}
              style={{ width: `${percent}%` }} />
            {overview.compactMark && <span aria-hidden className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-qn-text"
              style={{ left: `${overview.compactMark.percent}%` }} />}
          </div>
          {overview.compactMark && <p className="text-end text-ui-xs tabular-nums text-qn-muted">{overview.compactMark.label}</p>}
          <dl className={cn('grid gap-2 rounded-lg bg-qn-inset px-2.5 py-1.5', overview.stats.length > 3 ? 'grid-cols-2' : 'grid-cols-3')} aria-label="Tokens">
            {overview.stats.map(({ label, count }) => (
              <div key={label} className="min-w-0">
                <dt className="text-ui-xs text-qn-muted">{label}</dt>
                <dd className="font-medium tabular-nums wrap-anywhere">{formatContextWindowTokens(count)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {speed && <UsageGroup title={speed.title} value={speed.value}>
        {speedRows.length > 0 && <dl className="space-y-1">
          {speedRows.map(({ label, value }) => <div key={label} className="flex justify-between gap-2">
            <dt className="text-qn-muted">{label}</dt>
            <dd className="shrink-0 tabular-nums">{value}</dd>
          </div>)}
        </dl>}
      </UsageGroup>}
      {breakdown && <ContextBreakdownSection breakdown={breakdown} />}
      {[recent, session].map((usage) => usage && (
        <section key={usage.title}>
          <UsageGroup title={usage.title} value={usage.tokens !== null ? formatContextWindowTokens(usage.tokens) : undefined}>
            {usage.rows.length > 0 && (
              <dl className="space-y-0.5">
                {usage.rows.map(({ label, count, included }) => (
                  <div key={label} className={cn('flex justify-between gap-3', included && 'pl-3 text-ui-xs text-qn-muted')}>
                    <dt>{label}</dt>
                    <dd className="shrink-0 tabular-nums">{formatContextWindowTokens(count)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {usage.cacheRate && <p className="flex justify-between text-ui-xs tabular-nums text-qn-muted">
              <span>{t('缓存命中率')}</span><span>{usage.cacheRate}</span>
            </p>}
            {usage.estimatedCost && (
              <p className="text-ui-xs text-qn-muted">{t('估算费用 {cost}', { cost: usage.estimatedCost })}</p>
            )}
          </UsageGroup>
        </section>
      ))}
      {[tools, loadedTools].map((group) => group && (
        <section key={group.title} aria-label={group.title}>
          <UsageGroup title={group.title} value={group.summary}>
            <ul className="space-y-1.5 rounded-lg bg-qn-inset px-2.5 py-1.5 tabular-nums">
              {group.rows.map(({ label, count, details }) => (
                <li key={label}>
                  <div className="grid grid-cols-[minmax(0,1fr)_30%_3rem] items-center gap-2">
                    <span className="wrap-anywhere">{label}</span>
                    <span className="h-1.5" aria-hidden>
                      <span className="block h-full min-w-[3px] rounded-sm bg-qn-accent" style={{ width: `${count / group.total * 100}%` }} />
                    </span>
                    <span className="text-end">{formatTokenCount(count)}</span>
                  </div>
                  {details.length > 0 && <dl className="space-y-0.5 ps-3 pt-0.5 text-ui-xs text-qn-muted">
                    {details.map((tool) => <div key={tool.label} className="flex justify-between gap-2">
                      <dt className="min-w-0 truncate" data-qn-tip={tool.label}>{tool.label}</dt>
                      <dd className="shrink-0">{formatTokenCount(tool.count)}</dd>
                    </div>)}
                  </dl>}
                </li>
              ))}
            </ul>
          </UsageGroup>
        </section>
      ))}
      {!speed && !overview && !breakdown && !recent && !session && !tools && !loadedTools && <p className="text-ui-sm text-qn-muted">{t('尚无用量数据')}</p>}
    </div>
  )
}
