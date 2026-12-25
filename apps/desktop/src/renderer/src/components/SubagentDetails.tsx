import {
  t,
  collectSubagents,
  subagentAvatar, subagentAvatars, subagentRecordStatus, subagentStatusTone, subagentUsageLabel,
  type CodexRpcLike, type ItemView, type SubagentAvatar, type SubagentEntry, type ThreadView,
} from '@qn/codex-client'
import { createUseSubagentHistory } from '@qn/codex-client/browser/subagent-history'
import { subagentRobotShapes } from '@qn/codex-client/browser/subagentRobots'
import {
  Bot, ChevronRight, createLucideIcon, X,
} from 'lucide-react'
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { friendlyError } from '../lib/errors'
import { RefreshIcon } from './LoadingIcon'
import { StepDuration } from './MessageToolDetails'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { StatusDot } from './StatusDot'
import { Badge, EmptyState, ErrorNote, IconButton, Modal, Spinner } from './ui'

export const SubagentRpcContext = createContext<CodexRpcLike | null>(null)
const SubagentAvatarsContext = createContext<ReadonlyMap<string, SubagentAvatar> | null>(null)

/** 消息行与子代理列表共用同一份头像。只随成员变化更新，流式输出不触发重绘。 */
export function SubagentAvatarsProvider({ entries, children }: { entries: readonly SubagentEntry[]; children: ReactNode }) {
  const members = entries.map(({ key }) => key).join('\n')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 头像只取决于成员及其顺序
  const avatars = useMemo(() => subagentAvatars(entries), [members])
  return <SubagentAvatarsContext.Provider value={avatars}>{children}</SubagentAvatarsContext.Provider>
}

type SubagentRenderers = {
  renderItem: (item: ItemView) => ReactNode
  Markdown: ComponentType<{ text: string; streaming: boolean }>
}
const useSubagentHistory = createUseSubagentHistory({ useEffect, useMemo, useRef, useState }, friendlyError)

function AgentBadge({ status }: { status: string }) {
  const tone = subagentStatusTone(status)
  return <Badge tone={tone === 'active' ? 'accent' : tone}>{status || t('状态未知')}</Badge>
}

// 两端按相同顺序取机器人图形，头像前景向对应主题的正文色混合以保持对比度。
const ROBOT_ICONS = subagentRobotShapes.map((shape, i) => createLucideIcon(`qn-robot-${i + 1}`, shape))

function AgentAvatar({ entry, size = 17, className = 'size-8 rounded-lg' }: { entry?: SubagentEntry; size?: number; className?: string }) {
  const avatars = useContext(SubagentAvatarsContext)
  if (!entry) return <span className={`grid shrink-0 place-items-center bg-qn-hover text-qn-muted ${className}`} aria-hidden>
    <Bot size={size} strokeWidth={1.8} />
  </span>
  const { icon, color } = avatars?.get(entry.key) ?? subagentAvatar(entry.threadId || entry.key)
  const Icon = ROBOT_ICONS[icon]!
  const tint = `var(--color-qn-avatar-${color + 1})`
  return <span className={`grid shrink-0 place-items-center ${className}`} aria-hidden style={{
    backgroundColor: `color-mix(in srgb, ${tint} 18%, transparent)`,
    color: `color-mix(in srgb, ${tint} 52%, var(--color-qn-text))`,
  }}>
    <Icon size={size} />
  </span>
}

function AgentRecord({ entry, live, rpc, renderItem, Markdown }: {
  entry: SubagentEntry
  live?: ThreadView
  rpc: CodexRpcLike | null
} & SubagentRenderers) {
  const {
    threadId, view, items, name, metadata, task, turnError,
    reading, loadingEarlier, limit, error, refreshHistory, showEarlier,
  } = useSubagentHistory(entry, live, rpc)

  return (
    <section className="space-y-4" aria-label={t('子代理详情')}>
      <div className="flex items-start gap-2.5">
        <AgentAvatar entry={entry} size={21} />
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-ui-md font-semibold">{name}</h3>
          {metadata && <p className="mt-0.5 break-words text-ui-sm text-qn-muted">{metadata}</p>}
        </div>
        <AgentBadge status={subagentRecordStatus(entry.status, view)} />
      </div>
      {task && <section className="space-y-1">
        <h4 className="text-ui-sm font-medium text-qn-muted">{t('委派任务')}</h4>
        <div className="qn-markdown min-w-0 wrap-anywhere rounded-lg bg-qn-bg/60 px-3 py-2 text-ui">
          <Markdown text={task} streaming={false} />
        </div>
      </section>}
      {entry.result && <section className="space-y-1">
        <h4 className="text-ui-sm font-medium text-qn-muted">{t('返回结果')}</h4>
        {/* 结果多为 Markdown 报告，按回复同样的方式渲染（标题、列表、代码），并带复制按钮。 */}
        <div className="min-w-0 rounded-lg bg-qn-bg/60 px-3 py-2">
          {renderItem({ kind: 'agent', id: `${entry.key}:result`, text: entry.result, streaming: false })}
        </div>
      </section>}
      {entry.activity.length > 0 && (
        <details className="qn-details rounded-lg bg-qn-inset px-3 py-2 text-ui">
          <summary className="select-none font-medium text-qn-muted">{t('活动记录 · {count}', { count: entry.activity.length })}</summary>
          <ol className="mt-2 divide-y divide-qn-border">
            {entry.activity.map((event) => (
              <li key={event.id} className="py-2">
                <div className="flex items-center justify-between gap-2">
                  <span>{event.title}</span>
                  {event.status && <AgentBadge status={event.status} />}
                </div>
                {event.detail && event.detail !== task && (
                  <div className="qn-markdown mt-1 min-w-0 wrap-anywhere text-qn-muted">
                    <Markdown text={event.detail} streaming={false} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
      {threadId && <section className="space-y-2 border-t border-qn-border pt-3" aria-label={t('子对话记录')}>
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-ui-sm font-medium text-qn-muted">{items.length ? t('子对话记录 · {count} 条', { count: items.length }) : t('子对话记录')}</h4>
          <IconButton label={t('刷新记录')} size="sm" disabled={!rpc || reading} onClick={refreshHistory}>
            <RefreshIcon loading={reading} />
          </IconButton>
        </div>
        {reading && <Spinner label={t('正在读取子代理记录…')} />}
        {error && <ErrorNote message={error} />}
        {turnError && <ErrorNote message={turnError} />}
        {!rpc && <p className="text-ui-sm text-qn-muted">{t('对话连接暂不可用。')}</p>}
        {!items.length && !reading && !error && rpc && <p className="text-ui-sm text-qn-muted">{t('暂无子对话记录。')}</p>}
        {(items.length > limit || rpc && view?.historyCursor) && (
          <button type="button" className="qn-button" disabled={reading || loadingEarlier} onClick={() => void showEarlier()}>
            {loadingEarlier ? t('正在加载更早记录…') : t('查看更早记录')}
          </button>
        )}
        <div className="space-y-3">{items.slice(-limit).map(renderItem)}</div>
      </section>}
    </section>
  )
}

export function SubagentLauncher({ entries, threads, rpc, inDeliveryCard, ...renderers }: {
  entries: readonly SubagentEntry[]
  threads?: Readonly<Record<string, ThreadView>>
  rpc: CodexRpcLike | null
  inDeliveryCard?: boolean
} & SubagentRenderers) {
  const titleId = useId()
  const [selected, setSelected] = useState('')
  const entry = entries.find((item) => item.key === selected) ?? entries[0]
  const active = entries.filter(({ status }) => ['active', 'warn'].includes(subagentStatusTone(status))).length
  return (
    <PopoverRoot>
      <PopoverTrigger asChild>
        {inDeliveryCard ? <button type="button" aria-label={t('子代理')}
          className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-start text-ui-sm hover:bg-qn-hover">
          <Bot size={14} className="shrink-0 text-qn-muted" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t('{count} 个子代理', { count: entries.length })}</span>
          {active > 0 && <span className="shrink-0 text-ui-xs text-qn-accent">{t('{count} 个活动中', { count: active })}</span>}
          <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
        </button> : <IconButton label={t('子代理')} tooltipSide="bottom"
          className={entries.length ? 'w-auto gap-1.5 px-2 text-qn-accent' : undefined}>
          <Bot size={17} strokeWidth={1.8} aria-hidden />
          {entries.length > 0 && <span className="text-ui-sm tabular-nums" aria-hidden>{entries.length}</span>}
          {active > 0 && <StatusDot className="bg-qn-accent" />}
        </IconButton>}
      </PopoverTrigger>
      <PopoverContent side={inDeliveryCard ? 'left' : 'bottom'} align={inDeliveryCard ? 'start' : 'end'} aria-labelledby={titleId}
        className="qn-chat-float flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(700px,calc(100vw-24px))] flex-col overflow-hidden">
        <div className="flex shrink-0 items-center gap-2.5 border-b border-qn-border px-3 py-2.5">
          <AgentAvatar />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-ui-md font-semibold">{t('子代理')}</h2>
            <p className="text-ui-sm text-qn-muted">{t('{count} 个子代理', { count: entries.length })}
              {active > 0 ? ` · ${t('{count} 个活动中', { count: active })}` : ''}
            </p>
          </div>
          <PopoverClose asChild><IconButton label={t('关闭')} tooltip={false}><X size={16} /></IconButton></PopoverClose>
        </div>
        {entry ? (
          <SubagentAvatarsProvider entries={entries}>
            <div className="grid min-h-0 grid-cols-[minmax(160px,32%)_minmax(0,1fr)]">
              <div className="qn-scroll space-y-1 overflow-y-auto overscroll-contain border-r border-qn-border p-2" aria-label={t('子代理列表')}>
                {entries.map((item) => (
                  <button type="button" key={item.key} aria-pressed={item === entry} onClick={() => setSelected(item.key)}
                    className="flex w-full items-center gap-2 rounded-lg p-2 text-left hover:bg-qn-hover focus-visible:outline-qn-outline-hover aria-pressed:bg-qn-active">
                    <AgentAvatar entry={item} size={18} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui font-medium" data-qn-tip={item.name}>{item.name}</span>
                      <span className="mt-0.5 block truncate text-ui-sm text-qn-muted">{item.status || t('状态未知')}</span>
                      {item.usage && <span className="block truncate text-ui-xs tabular-nums text-qn-muted" data-qn-tip={subagentUsageLabel(item.usage)}>
                        {subagentUsageLabel(item.usage)}
                      </span>}
                    </span>
                    <ChevronRight size={13} className="shrink-0 text-qn-dim" aria-hidden />
                  </button>
                ))}
              </div>
              <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain p-4" key={entry.key}>
                <SubagentRpcContext.Provider value={rpc}>
                  <AgentRecord entry={entry} live={entry.threadId ? threads?.[entry.threadId] : undefined} rpc={rpc} {...renderers} />
                </SubagentRpcContext.Provider>
              </div>
            </div>
          </SubagentAvatarsProvider>
        ) : <EmptyState>{t('当前对话暂无子代理。')}</EmptyState>}
      </PopoverContent>
    </PopoverRoot>
  )
}

export function SubagentDetails({ item, ...renderers }: {
  item: Extract<ItemView, { kind: 'subagent' }>
} & SubagentRenderers) {
  const { Markdown } = renderers
  const rpc = useContext(SubagentRpcContext)
  const [selected, setSelected] = useState<string | null>(null)
  const entries = collectSubagents([item])
  const entry = entries.find((candidate) => candidate.key === selected) ?? entries[0]
  return (
    <div>
      <button type="button" className="qn-message-activity flex min-h-8 w-full items-center gap-2 rounded-lg text-left text-ui text-qn-muted hover:bg-qn-hover hover:text-qn-text" aria-haspopup="dialog"
        onClick={() => setSelected(entries[0]?.key ?? '')}>
        {entries.length === 1
          ? <AgentAvatar entry={entries[0]} size={14} className="size-5 rounded-md" />
          : <Bot size={16} strokeWidth={1.8} className="shrink-0 text-qn-muted" aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{item.title}{entries.length > 1 ? ` · ${entries.length}` : ''}</span>
        {item.status && <AgentBadge status={item.status} />}
        <StepDuration item={item} />
        <ChevronRight size={15} className="shrink-0 text-qn-dim" aria-hidden />
      </button>
      {selected !== null && (
        <Modal title={item.title} width="max-w-3xl" onClose={() => setSelected(null)}>
          {entries.length > 1 && <div className="mb-3 flex flex-wrap gap-2" aria-label={t('子代理列表')}>
            {entries.map((candidate) => <button type="button" key={candidate.key} aria-pressed={candidate === entry}
              className="qn-button-subtle" onClick={() => setSelected(candidate.key)}>
              {candidate.name}
            </button>)}
          </div>}
          {entry
            ? <AgentRecord key={entry.key} entry={entry} rpc={rpc} {...renderers} />
            : <div className="qn-markdown wrap-anywhere text-ui-md text-qn-muted">
                <Markdown text={item.detail || t('暂无子代理详情。')} streaming={false} />
              </div>}
        </Modal>
      )}
    </div>
  )
}
