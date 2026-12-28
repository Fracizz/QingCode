import {
  collectSubagents,
  subagentAvatar, subagentAvatars, subagentRecordStatus, subagentStatusTone, subagentUsageLabel,
  type CodexRpcLike, type ItemView, type SubagentAvatar, type SubagentEntry, type ThreadView,
  t,
  translateMessage,
} from '@qn/codex-client'
import { createUseSubagentHistory } from '@qn/codex-client/browser/subagent-history'
import { subagentRobotShapes } from '@qn/codex-client/browser/subagentRobots'
import {
  ArrowLeft, Bot, ChevronRight, createLucideIcon, RotateCw,
} from 'lucide-react'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { friendlyError } from '../state'
import { Badge, Button, Dialog, Empty, Loading, Note } from './ui'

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
  return <Badge tone={tone === 'active' ? 'accent' : tone}>{status ? translateMessage(status) : t('状态未知')}</Badge>
}

// 两端按相同顺序取机器人图形，头像前景向对应主题的正文色混合以保持对比度。
const ROBOT_ICONS = subagentRobotShapes.map((shape, i) => createLucideIcon(`qn-robot-${i + 1}`, shape))

function AgentAvatar({ entry, size = 17, className = 'size-8 rounded-lg' }: { entry: SubagentEntry; size?: number; className?: string }) {
  const avatars = useContext(SubagentAvatarsContext)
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
          <h3 className="break-words text-sm font-semibold">{name}</h3>
          {metadata && <p className="mt-0.5 break-words text-xs text-qn-muted">{metadata}</p>}
        </div>
        <AgentBadge status={subagentRecordStatus(entry.status, view)} />
      </div>
      {task && <section className="space-y-1">
        <h4 className="text-xs font-medium text-qn-muted">{t('委派任务')}</h4>
        <div className="qn-markdown qn-surface min-w-0 px-3 py-2">
          <Markdown text={task} streaming={false} />
        </div>
      </section>}
      {entry.result && <section className="space-y-1">
        <h4 className="text-xs font-medium text-qn-muted">{t('返回结果')}</h4>
        <div className="qn-markdown qn-surface min-w-0 px-3 py-2">
          <Markdown text={entry.result} streaming={false} />
        </div>
      </section>}
      {entry.activity.length > 0 && (
        <details className="qn-surface px-3 py-2 text-[13px]">
          <summary className="select-none font-medium text-qn-muted">{t('活动记录 · {count}', { count: entry.activity.length })}</summary>
          <ol className="mt-2 divide-y divide-qn-border">
            {entry.activity.map((event) => (
              <li key={event.id} className="py-2">
                <div className="flex items-center justify-between gap-2">
                  <span>{translateMessage(event.title)}</span>
                  {event.status && <AgentBadge status={event.status} />}
                </div>
                {event.detail && event.detail !== task && (
                  <div className="qn-markdown mt-1 min-w-0 text-qn-muted">
                    <Markdown text={event.detail} streaming={false} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
      {threadId && <section className="space-y-2 border-t border-qn-divider pt-3" aria-label={t('子对话记录')}>
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-medium text-qn-muted">{items.length ? t('子对话记录 · {count} 条', { count: items.length }) : t('子对话记录')}</h4>
          <Button variant="ghost" aria-label={t('刷新记录')} disabled={!rpc || reading} onClick={refreshHistory}>
            <RotateCw size={16} aria-hidden />
          </Button>
        </div>
        {reading && <Loading text={t('正在读取子代理记录…')} />}
        {error && <Note tone="error" message={error} />}
        {turnError && <Note tone="error" message={turnError} />}
        {!rpc && <p className="text-xs text-qn-muted">{t('对话连接暂不可用。')}</p>}
        {!items.length && !reading && !error && rpc && <p className="text-xs text-qn-muted">{t('暂无子对话记录。')}</p>}
        {(items.length > limit || rpc && view?.historyCursor) && (
          <div className="flex justify-end">
            <Button variant="ghost" disabled={reading || loadingEarlier} onClick={() => void showEarlier()}>
              {loadingEarlier ? t('正在加载更早记录…') : t('查看更早记录')}
            </Button>
          </div>
        )}
        <div className="space-y-3">{items.slice(-limit).map(renderItem)}</div>
      </section>}
    </section>
  )
}

export function SubagentDialog({ entries, threads, rpc, onClose, ...renderers }: {
  entries: readonly SubagentEntry[]
  threads?: Readonly<Record<string, ThreadView>>
  rpc: CodexRpcLike | null
  onClose: () => void
} & SubagentRenderers) {
  const [selected, setSelected] = useState('')
  const entry = entries.find((item) => item.key === selected)
  const active = entries.filter(({ status }) => ['active', 'warn'].includes(subagentStatusTone(status))).length

  return (
    <Dialog title={t('子代理')} placement="full" onClose={onClose}>
      <SubagentAvatarsProvider entries={entries}>
        <div className="qn-scroll qn-subagent-body" key={entry?.key ?? 'list'}>
          {entry ? (
            <SubagentRpcContext.Provider value={rpc}>
              <Button variant="ghost" className="mb-3 gap-1" onClick={() => setSelected('')}>
                <ArrowLeft size={16} aria-hidden /> {t('返回子代理列表')}
              </Button>
              <AgentRecord entry={entry} live={entry.threadId ? threads?.[entry.threadId] : undefined} rpc={rpc} {...renderers} />
            </SubagentRpcContext.Provider>
          ) : entries.length > 0 ? (
            <>
              <p className="mb-3 text-sm text-qn-muted">{entries.length === 1 ? t('1 个子代理') : t('{count} 个子代理', { count: entries.length })}{active > 0 ? ` · ${t('{count} 个活动中', { count: active })}` : ''}</p>
              <div className="space-y-1.5" aria-label={t('子代理列表')}>
                {entries.map((item) => (
                  <button type="button" key={item.key} onClick={() => setSelected(item.key)}
                    className="flex min-h-14 w-full items-center gap-2.5 qn-surface px-2.5 py-2 text-left active:bg-qn-hover">
                    <AgentAvatar entry={item} size={18} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{item.name}</span>
                      {item.task && <span className="mt-0.5 block truncate text-xs text-qn-muted">{item.task}</span>}
                      {item.usage && <span className="mt-0.5 block truncate text-xs tabular-nums text-qn-muted">{subagentUsageLabel(item.usage)}</span>}
                    </span>
                    <AgentBadge status={item.status} />
                    <ChevronRight size={15} className="shrink-0 text-qn-muted" aria-hidden />
                  </button>
                ))}
              </div>
            </>
          ) : <Empty>{t('当前对话暂无子代理。')}</Empty>}
        </div>
      </SubagentAvatarsProvider>
    </Dialog>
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
    <div className="qn-tool">
      <button type="button" className="qn-tool-row w-full text-left" aria-haspopup="dialog"
        onClick={() => setSelected(entries[0]?.key ?? '')}>
        {entries.length === 1 && entry
          ? <AgentAvatar entry={entry} size={14} className="size-5 rounded-md" />
          : <Bot size={16} strokeWidth={1.8} className="shrink-0 text-qn-muted" aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{translateMessage(item.title)}{entries.length > 1 ? ` · ${entries.length}` : ''}</span>
        {item.status && <AgentBadge status={item.status} />}
        <ChevronRight size={15} className="shrink-0 text-qn-dim" aria-hidden />
      </button>
      {selected !== null && (
        <Dialog title={translateMessage(item.title)} placement="full" onClose={() => setSelected(null)}>
          <div className="qn-scroll qn-subagent-body">
            {entries.length > 1 && <div className="mb-3 flex flex-wrap gap-2" aria-label={t('子代理列表')}>
              {entries.map((candidate) => <Button key={candidate.key} aria-pressed={candidate === entry}
                variant={candidate === entry ? 'primary' : 'ghost'} onClick={() => setSelected(candidate.key)}>
                {candidate.name}
              </Button>)}
            </div>}
            {entry
              ? <AgentRecord key={entry.key} entry={entry} rpc={rpc} {...renderers} />
              : <div className="qn-markdown text-qn-muted">
                  <Markdown text={item.detail || t('暂无子代理详情。')} streaming={false} />
                </div>}
          </div>
        </Dialog>
      )}
    </div>
  )
}
