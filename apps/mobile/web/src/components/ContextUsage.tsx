import { AGENT_CAPABILITIES, COMPACT_INSTRUCTIONS_LIMIT, contextSpeed, contextUsage, contextUsageDetails, estimatedTurnUsage, formatContextPercent, formatContextWindowTokens, formatTokenCount, t, tokenSpeedDetails, type AgentKind, type CodexRpcLike, type ContextBreakdown, type TerminalChatState, type ThreadView } from '@qn/codex-client'
import { createUseContextBreakdown } from '@qn/codex-client/browser/context-breakdown'
import { ChevronRight } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { Button, Dialog, LoadingIcon } from './ui'

const useContextBreakdown = createUseContextBreakdown({ useEffect, useState })

export function ContextUsage({ tokenUsage, agent, thread, terminal, rpc, compact, panel: controlledPanel, onPanelChange }: {
  tokenUsage: unknown
  agent: AgentKind
  thread?: ThreadView
  terminal?: TerminalChatState
  /** 有连接时可读取占用构成，终端聊天不提供。 */
  rpc?: CodexRpcLike
  compact?: { busy: boolean; blockedReason: string | null; willQueue?: boolean; onCompact: (instructions?: string) => void }
  panel?: 'usage' | null
  onPanelChange?: (panel: 'usage' | null) => void
}) {
  const [ownPanel, setOwnPanel] = useState<'usage' | null>(null)
  const [instructions, setInstructions] = useState('')
  const panel = controlledPanel === undefined ? ownPanel : controlledPanel
  const setPanel = onPanelChange ?? setOwnPanel
  const sdkBreakdown = useContextBreakdown(panel && !terminal && AGENT_CAPABILITIES[agent].contextBreakdown ? rpc : undefined, thread?.id, tokenUsage)
  const usage = contextUsage(tokenUsage)
  const turn = estimatedTurnUsage(tokenUsage)
  const speed = terminal ? undefined : contextSpeed(thread)
  const speedRows = panel && speed ? tokenSpeedDetails(speed.sample, 'usage') : []
  const sessionUsage = !!speed || turn !== null || !!thread?.sessionUsage || (agent === 'codex' && tokenUsage != null)
  if (!terminal && !usage && !sessionUsage && !compact && !panel) return null

  const percent = usage?.percent ?? 0
  const label = usage ? t('上下文已用 {percent}%', { percent }) : t('暂无上下文用量')
  const color = percent >= 90 ? 'text-qn-danger' : percent >= 75 ? 'text-qn-warn' : 'text-qn-muted'
  // 进度条正常时用品牌色，接近上限才换成警示色。
  const meterColor = percent >= 90 ? 'text-qn-danger' : percent >= 75 ? 'text-qn-warn' : 'text-qn-accent'
  const busy = compact?.busy === true
  const details = panel ? contextUsageDetails(tokenUsage, agent, thread, terminal) : null
  const breakdown = sdkBreakdown ?? details?.composition
  const supportsInstructions = AGENT_CAPABILITIES[agent].compactInstructions && thread?.compactInstructions
  const close = () => { setInstructions(''); setPanel(null) }
  return (
    <>
      {speed?.active && speed.value && <span className="qn-composer-speed text-xs tabular-nums text-qn-muted"
        aria-label={`${speed.title} ${speed.value}`}>{speed.value}</span>}
      <Button variant="ghost" className="qn-icon-button"
        aria-label={busy ? t('正在压缩对话') : !usage && (sessionUsage || terminal) ? t('查看对话用量') : t('查看上下文，{label}', { label })}
        aria-haspopup="dialog" onClick={() => setPanel('usage')}>
        <span className={`relative shrink-0 ${color}`} aria-hidden>
          {busy ? <LoadingIcon size={18} /> : (
            <>
              <ProgressRing percent={percent} />
              {/* 数字字形在行框内偏下，微调到圆心。 */}
              {usage && (
                <span className={`absolute inset-0 grid -translate-y-[0.5px] place-items-center text-3xs leading-none font-medium tabular-nums${percent === 100 ? ' scale-x-85' : ''}`}>
                  {percent}
                </span>
              )}
            </>
          )}
        </span>
      </Button>
      {details && (
        <Dialog title={t('对话用量')} onClose={close}>
          {/* 数据区单独滚动，压缩操作固定在底部。滚到顶时仍可下拉收起弹层。 */}
          <div className="qn-model-sheet-body qn-ctx-sheet" onTouchStart={(event) => { if (event.currentTarget.scrollTop > 0) event.stopPropagation() }}>
            {details.overview && (
              <section className="qn-ctx" aria-label={t('上下文占用')}>
                <div className="qn-ctx-head">
                  <h3>{t('上下文占用')}
                    <span className="ml-2 text-xs font-normal text-qn-muted">tokens</span>
                    {details.overview.estimated && <span className="ml-2 text-xs font-normal text-qn-muted">{t('估算')}</span>}
                  </h3>
                  <span className={`shrink-0 tabular-nums ${percent >= 75 ? color : ''}`}>{percent}%</span>
                </div>
                <progress className={`qn-meter ${meterColor}`} aria-label={label} max={100} value={percent} />
                <dl className={`qn-settings-group grid gap-2 px-3 py-2 ${details.overview.stats.length > 3 ? 'grid-cols-2' : 'grid-cols-3'}`} aria-label="Tokens">
                  {details.overview.stats.map(({ label, count }) => (
                    <div key={label} className="min-w-0">
                      <dt className="text-xs text-qn-muted">{label}</dt>
                      <dd className="text-sm font-medium tabular-nums wrap-anywhere">{formatContextWindowTokens(count)}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            {speed && <UsageGroup title={speed.title} value={speed.value} collapsible={speedRows.length > 0}>
              {speedRows.length > 0 && <dl className="qn-settings-group space-y-1 px-3 py-2 text-sm">
                {speedRows.map(({ label, value }) => <div key={label} className="flex justify-between gap-2">
                  <dt className="text-qn-muted">{label}</dt>
                  <dd className="shrink-0 tabular-nums">{value}</dd>
                </div>)}
              </dl>}
            </UsageGroup>}
            {breakdown && <BreakdownSection breakdown={breakdown} />}
            {[details.recent, details.session].map((section) => section && (
              <UsageGroup key={section.title} title={section.title}
                value={section.tokens === null ? undefined : formatContextWindowTokens(section.tokens)}
                collapsible={section.rows.length > 0}>
                {section.rows.length > 0 && (
                  <div className="qn-settings-group gap-x-4 gap-y-1 px-3 py-2">
                    <dl className="min-w-0 space-y-0.5">
                      {section.rows.map(({ label, count, included }) => (
                        <div key={label} className={`flex items-baseline justify-between gap-2 ${included ? 'ps-3 text-xs text-qn-muted' : 'text-sm'}`}>
                          <dt className="min-w-0">{label}</dt>
                          <dd className="shrink-0 tabular-nums">{formatContextWindowTokens(count)}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
                {section.cacheRate && <p className="qn-ctx-note flex justify-between px-3 pt-1 tabular-nums">
                  <span>{t('缓存命中率')}</span><span>{section.cacheRate}</span>
                </p>}
                {section.estimatedCost && (
                  <p className="qn-ctx-note px-3 pt-1">{t('估算费用 {cost}', { cost: section.estimatedCost })}</p>
                )}
              </UsageGroup>
            ))}
            {details.tools && (
              <UsageGroup title={details.tools.title} value={formatTokenCount(details.tools.total)}>
                <dl className="qn-settings-group grid grid-cols-2 gap-x-3 gap-y-1 px-3 py-2 text-xs">
                  {details.tools.rows.map(({ label, count }, index) => (
                    <div key={`${label}-${index}`} className="flex min-w-0 items-baseline justify-between gap-2">
                      <dt className="line-clamp-2 min-w-0 wrap-anywhere text-qn-muted" title={label}>{label}</dt>
                      <dd className="shrink-0 tabular-nums">{formatTokenCount(count)}</dd>
                    </div>
                  ))}
                </dl>
              </UsageGroup>
            )}
            {details.loadedTools !== null && <p className="qn-ctx-note flex justify-between tabular-nums">
              <span>{t('已加载记录中的工具调用')}</span><span>{formatTokenCount(details.loadedTools)}</span>
            </p>}
            {!speed && !details.overview && !breakdown && !details.recent && !details.session && !details.tools && !details.loadedTools && (
              <p className="qn-ctx-note">{t('尚无用量数据')}</p>
            )}
          </div>
          <div className="qn-model-sheet-footer qn-ctx-footer">
            {compact && (
              <>
                <div className="flex items-end gap-2">
                  {supportsInstructions && <textarea rows={1} className="qn-textarea" value={instructions} maxLength={COMPACT_INSTRUCTIONS_LIMIT}
                    aria-label={t('压缩时保留的重点（选填）')} placeholder={t('保留重点（选填）')}
                    disabled={busy || !!compact.blockedReason} onChange={(event) => setInstructions(event.target.value)} />}
                  <Button className={supportsInstructions ? 'shrink-0' : 'flex-1'} disabled={busy || !!compact.blockedReason} onClick={() => {
                    close()
                    if (supportsInstructions && instructions.trim()) compact.onCompact(instructions)
                    else compact.onCompact()
                  }}>
                    {busy ? t('正在压缩对话…') : compact.willQueue ? t('排队压缩') : t('压缩对话')}
                  </Button>
                </div>
                <p className="qn-ctx-note">
                  {!busy && compact.blockedReason ? compact.blockedReason
                    : !busy && compact.willQueue ? t('当前一轮和已排队的内容处理完后开始压缩。')
                    : t('压缩会总结较早的对话，让后续回复使用更短的上下文。账号已用额度不会恢复。')}
                </p>
              </>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}

/** 摘要保留总数。没有可展开的明细时，直接显示已有读数。 */
function UsageGroup({ title, value, estimated, collapsible = true, children }: {
  title: string; value?: string; estimated?: boolean; collapsible?: boolean; children: ReactNode
}) {
  const heading = <>
    <h3 className="min-w-0 wrap-anywhere">{title}
      {estimated && <span className="ml-2 text-xs font-normal text-qn-muted">{t('估算')}</span>}
    </h3>
    {value && <span className="ms-auto text-end text-xs font-normal tabular-nums text-qn-muted wrap-anywhere">{value}</span>}
  </>
  if (!collapsible) return <section aria-label={title}><div className="qn-ctx-head">{heading}</div>{children}</section>
  return (
    <details className="group/usage min-w-0" aria-label={title}>
      <summary className="qn-ctx-head qn-ctx-toggle">
        {heading}
        <ChevronRight size={16} className="shrink-0 text-qn-muted transition-transform group-open/usage:rotate-90" aria-hidden />
      </summary>
      {children}
    </details>
  )
}

/** 上下文由哪些内容占用，从多到少排列，默认折叠。条形只用来比较大小，按最大的一类缩放。 */
function BreakdownSection({ breakdown: { used, reserved, deferred, usageTitle } }: { breakdown: ContextBreakdown }) {
  const notes = [
    reserved > 0 && t('压缩预留 {count}', { count: formatContextWindowTokens(reserved) }),
    deferred > 0 && t('按需加载 {count}，未占用上下文', { count: formatContextWindowTokens(deferred) }),
  ].filter(Boolean)
  return (
    <UsageGroup title={usageTitle ?? t('占用构成')} estimated={!usageTitle}>
      <ul className="qn-settings-group px-3 py-1.5 text-sm">
        {used.map(({ id, name, tokens, percent, details }) => {
          const row = <span className="flex min-h-7 items-center gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-1">
              <span className="wrap-anywhere">{name}</span>
              {details.length > 0 && <ChevronRight size={14} className="shrink-0 text-qn-dim transition-transform group-open:rotate-90" aria-hidden />}
            </span>
            <span className="h-1.5 w-[16%] shrink-0" aria-hidden>
              <span className="block h-full min-w-[3px] rounded-sm bg-qn-accent" style={{ width: `${tokens / used[0]!.tokens * 100}%` }} />
            </span>
            <span className="min-w-16 shrink-0 text-end tabular-nums">{formatContextWindowTokens(tokens)}</span>
            <span className="w-10 shrink-0 text-end text-xs tabular-nums text-qn-muted">{formatContextPercent(percent)}</span>
          </span>
          return <li key={id}>{details.length ? <details className="group">
            <summary className="block list-none [&::-webkit-details-marker]:hidden">{row}</summary>
            <ul className="mb-1.5 space-y-1 text-xs text-qn-muted">
              {details.map((part) => <li key={part.name} className="flex justify-between gap-3">
                <span className="min-w-0 truncate">{part.label}</span>
                <span className="shrink-0 tabular-nums">{formatContextWindowTokens(part.tokens)}</span>
              </li>)}
            </ul>
          </details> : row}</li>
        })}
      </ul>
      {notes.length > 0 && <p className="qn-ctx-note mt-1.5">{notes.join(' · ')}</p>}
    </UsageGroup>
  )
}

function ProgressRing({ percent }: { percent: number }) {
  const size = 22
  const center = size / 2
  const strokeWidth = 2.5
  const radius = center - strokeWidth / 2
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" data-testid="context-ring"
      fill="none" stroke="currentColor" strokeWidth={strokeWidth}>
      <circle cx={center} cy={center} r={radius} opacity="0.25" />
      <circle cx={center} cy={center} r={radius} pathLength="100" strokeDasharray={`${percent} 100`} />
    </svg>
  )
}
