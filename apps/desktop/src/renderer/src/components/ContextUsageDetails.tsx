import { Children, useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { AGENT_CAPABILITIES, contextSpeed, contextUsageDetails, formatContextWindowTokens, formatTokenCount, t, type AgentKind, type CodexRpcLike, type TerminalChatState, type ThreadView } from '@qn/codex-client'
import { createUseContextBreakdown } from '@qn/codex-client/browser/context-breakdown'
import { cn } from '../lib/cn'
import { ContextBreakdownSection } from './ContextBreakdown'
import { ContextRing } from './ModelPicker'
import { PopoverAnchor, PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'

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
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          // 焦点放在浮层本身，不让第一个可点的分组带着焦点框出现。
          if (interactive) (event.currentTarget as HTMLElement).focus()
        }}
        className="qn-chat-float flex max-h-(--radix-popover-content-available-height) w-[min(320px,calc(100vw-32px))] flex-col overflow-hidden"
      >
        <h2 id={titleId} className="sr-only">{t('对话用量')}</h2>
        <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain px-3 py-2.5">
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
  const note = blocked ?? (willQueue ? t('当前一轮和已排队的内容处理完后开始压缩。') : t('总结较早的对话以缩短上下文，不恢复账号额度。'))
  const button = <PopoverClose asChild>
    <button type="button" className="qn-button qn-button-sm shrink-0" disabled={!!blocked} onClick={onConfirm}>
      {compacting ? t('正在压缩对话…') : willQueue ? t('排队压缩') : t('压缩对话')}
    </button>
  </PopoverClose>
  return (
    <div className="shrink-0 border-t border-qn-border px-3 py-2">
      {children ? <>
        <div className="flex items-center gap-2">{children}{button}</div>
        <p className="pt-1.5 text-ui-xs leading-4 text-qn-muted">{note}</p>
      </> : <div className="flex items-center justify-between gap-2.5">
        <p className="min-w-0 text-ui-xs leading-4 text-qn-muted">{note}</p>
        {button}
      </div>}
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
  const breakdown = useContextBreakdown(AGENT_CAPABILITIES[agent].contextBreakdown && !terminal ? rpc : undefined, thread?.id, thread?.tokenUsage)
  const { overview, tokens, tools } = contextUsageDetails(
    terminal ? terminal.tokenUsage : thread?.tokenUsage, agent, thread, terminal, breakdown,
  )
  const percent = overview?.percent ?? 0
  return (
    <div className="space-y-2.5 text-ui-sm leading-[1.35]">
      {overview && (
        <section className="space-y-1.5" aria-label={t('上下文占用')}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h3 className="font-medium">{t('上下文占用')}
              {overview.estimated && <span className="ml-2 text-ui-xs font-normal text-qn-muted">{t('估算')}</span>}
            </h3>
            <span className="ms-auto text-ui-xs tabular-nums text-qn-muted">
              {formatContextWindowTokens(overview.used)} / {formatContextWindowTokens(overview.window)}
            </span>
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
          {(overview.modelWindow !== undefined || overview.compactMark) && <p className="flex flex-wrap justify-between gap-x-3 text-ui-xs tabular-nums text-qn-muted">
            {overview.modelWindow !== undefined && <span>{t('模型完整窗口')} {formatContextWindowTokens(overview.modelWindow)}</span>}
            {overview.compactMark && <span className="ms-auto">{overview.compactMark.label}</span>}
          </p>}
        </section>
      )}
      {!!breakdown?.used.length && <ContextBreakdownSection breakdown={breakdown} />}
      {(tokens || tools) && <div className="space-y-1.5">
        {tokens && <TokenSection usage={tokens} />}
        {tools && <ToolSection group={tools} />}
      </div>}
      {!overview && !breakdown?.used.length && !tokens && !tools && <p className="text-ui-sm text-qn-muted">{t('尚无用量数据')}</p>}
    </div>
  )
}

type UsageDetails = ReturnType<typeof contextUsageDetails>

function TokenSection({ usage }: { usage: NonNullable<UsageDetails['tokens']> }) {
  return (
    <section aria-label={usage.title}>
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
      </UsageGroup>
    </section>
  )
}

function ToolSection({ group }: { group: NonNullable<UsageDetails['tools']> }) {
  return (
    <section aria-label={group.title}>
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
  )
}
