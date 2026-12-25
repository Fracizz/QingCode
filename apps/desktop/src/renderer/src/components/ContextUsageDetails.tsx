import { useEffect, useId, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { AGENT_CAPABILITIES, contextUsageDetails, formatContextWindowTokens, formatTokenCount, t, type AgentKind, type CodexRpcLike, type TerminalChatState, type ThreadView } from '@qn/codex-client'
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
  return (
    <PopoverRoot open={open} onOpenChange={onOpenChange}>
      {interactive ? (
        <PopoverTrigger asChild><ContextRing tokenUsage={tokenUsage} /></PopoverTrigger>
      ) : (
        <>
          {open && <PopoverAnchor asChild><span aria-hidden className="w-0 self-stretch" /></PopoverAnchor>}
          <ContextRing tokenUsage={tokenUsage} />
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

export function ContextUsageDetails({ thread, agent, terminal, rpc }: UsageSource) {
  const sdkBreakdown = useContextBreakdown(AGENT_CAPABILITIES[agent].contextBreakdown && !terminal ? rpc : undefined, thread?.id, thread?.tokenUsage)
  const { overview, recent, session, tools, loadedTools, composition } = contextUsageDetails(terminal ? terminal.tokenUsage : thread?.tokenUsage, agent, thread, terminal)
  const breakdown = sdkBreakdown ?? composition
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
          <div className="h-1 overflow-hidden rounded-full bg-qn-border-strong" role="progressbar"
            aria-label={t('上下文占用')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className={cn('h-full rounded-full', percent >= 90 ? 'bg-qn-danger' : percent >= 75 ? 'bg-qn-warn' : 'bg-qn-accent')}
              style={{ width: `${percent}%` }} />
          </div>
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
      {breakdown && <ContextBreakdownSection breakdown={breakdown} />}
      {[recent, session].map((usage) => usage && (
        <section className="space-y-1" key={usage.title}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="font-medium">{usage.title}</h3>
            {usage.tokens !== null && <span className="text-ui-xs tabular-nums text-qn-muted">{formatTokenCount(usage.tokens)} tokens</span>}
          </div>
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
        </section>
      ))}
      {tools && (
        <section className="space-y-1" aria-label={tools.title}>
          <div className="flex items-baseline justify-between gap-3 font-medium">
            <h3>{tools.title}</h3>
            <span className="tabular-nums">{formatTokenCount(tools.total)}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 rounded-lg bg-qn-inset px-2.5 py-1.5">
            {tools.rows.map(({ label, count }, index) => (
              <div key={`${label}-${index}`} className="flex min-w-0 items-baseline justify-between gap-2">
                <dt className="line-clamp-2 min-w-0 wrap-anywhere text-qn-muted" data-qn-tip={label}>{label}</dt>
                <dd className="shrink-0 tabular-nums">{formatTokenCount(count)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {loadedTools !== null && <p className="flex justify-between text-ui-xs tabular-nums text-qn-muted">
        <span>{t('已加载记录中的工具调用')}</span><span>{formatTokenCount(loadedTools)}</span>
      </p>}
      {!overview && !breakdown && !recent && !session && !tools && !loadedTools && <p className="text-ui-sm text-qn-muted">{t('尚无用量数据')}</p>}
    </div>
  )
}
