import { memo, useCallback, useSyncExternalStore } from 'react'
import { FileText, Layers, Lightbulb, ListChecks } from 'lucide-react'
import { backgroundTaskLabel, formatReplyTime, localReplyDay, quietTurnLabel, subscribeToQuietTurn, subscribeToReplyDay, t, workSummaryLabel, type ItemView, type ThreadActivity, type UserInput } from '@qn/codex-client'
import { cn } from '../lib/cn'
import type { SkillRef } from '../lib/attachments'
import { formatStoppedDuration, isEmptyReasoning, isGroupRunning, summarizeTools, type FlowEntry } from '../lib/turnGroups'
import type { LinkContext } from '../features/files'
import { FeedbackRow } from './FeedbackRow'
import { LoadingIcon } from './LoadingIcon'
import { ThinkingIndicator } from './ThinkingIndicator'
import { useTurnElapsed } from './TurnElapsed'
import { TerminalIcon } from './TerminalIcon'
import { MessageActions } from './MessageActions'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { ReplyMarkdown } from './MessageMarkdown'
import { ActivityDetails, CommandItem, FileChangeItem, isRunning, statusTone, ToolPages, ToolRow } from './MessageToolDetails'
import { SubagentDetails } from './SubagentDetails'
import { UserMessage, type ContinueAction } from './UserMessage'
import { Badge } from './ui'

export { ReplyMarkdown } from './MessageMarkdown'

function ReplyTime({ completedAtMs, className }: { completedAtMs: number; className: string }) {
  const day = useSyncExternalStore(subscribeToReplyDay, localReplyDay, localReplyDay)
  const time = formatReplyTime(completedAtMs, day)
  return time && <time className={className} dateTime={time.dateTime} data-qn-tip={time.full}>{time.label}</time>
}

function AgentMessage({ id, text, model, streaming, completedAtMs, showStreamingDots, onFork }: {
  id: string; text: string; model?: string; streaming: boolean; completedAtMs?: number; showStreamingDots?: boolean
  onFork?: (itemId: string) => (() => void) | undefined
}) {
  return (
    <div className="group/msg">
      {!streaming && completedAtMs !== undefined && <ReplyTime completedAtMs={completedAtMs} className="mb-1 block text-ui-sm tabular-nums text-qn-muted" />}
      <div className={cn('qn-markdown break-words font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-prose', streaming && showStreamingDots && 'qn-streaming')}>
        <ReplyMarkdown text={text} streaming={streaming} />
      </div>
      {!streaming && <MessageActions markdown={text} model={model} onContinue={onFork?.(id)} />}
    </div>
  )
}

export function TurnProgress({ activity, backgroundLabel, waitDeadline, startedAtMs }: { activity?: ThreadActivity; backgroundLabel?: string; waitDeadline?: number; startedAtMs?: number }) {
  const subscribe = useCallback((notify: () => void) => subscribeToQuietTurn(waitDeadline, notify), [waitDeadline])
  const waiting = useSyncExternalStore(subscribe, () => quietTurnLabel(waitDeadline))
  // 等待审批、等待输入也接着计时：用户问的是本轮一共花了多久。
  const elapsed = useTurnElapsed(startedAtMs)
  const message = activity === 'input' ? t('等待输入…') : activity === 'pending' ? t('等待审批…') : waiting ?? backgroundLabel ?? t('正在处理…')
  return (
    <FeedbackRow
      message={elapsed === null ? message : `${message} · ${elapsed}`}
      dismissible={false}
      icon={<ThinkingIndicator paused={activity === 'input' || activity === 'pending'} />}
      className="qn-message-activity text-ui leading-6 text-qn-muted"
    />
  )
}

export function TurnStopped({ durationMs }: { durationMs: number | null }) {
  const message = durationMs === null ? t('本轮已中断') : t('本轮已中断，已用时 {duration}', { duration: formatStoppedDuration(durationMs) })
  return (
    <div className="text-ui leading-6 text-qn-muted">
      <span className="inline-flex items-center gap-2" role="status">
        <span className="grid size-4 shrink-0 place-items-center rounded-full bg-qn-muted/20" aria-hidden>
          <span className="size-1.5 rounded-[1.5px] bg-qn-muted" />
        </span>
        {message}
      </span>
    </div>
  )
}

type MessageItemProps = {
  item: ItemView
  attachmentContext?: LinkContext
  availableSkills?: readonly SkillRef[]
  showStreamingDots?: boolean
  replyTimeInSummary?: boolean
  onFork?: (itemId: string) => (() => void) | undefined
  onEdit?: (text: string, input: UserInput[]) => Promise<boolean>
  revisionScope?: string
  continueAction?: ContinueAction
  retryAction?: ContinueAction
  /** 重发会分出新会话时的说明；有值时编辑框里常驻显示。 */
  editNote?: string
  /** 由用户在原终端另选历史消息和恢复范围。 */
  onOpenRewindMenu?: () => void
  /** 把文件回到这条消息所在轮次开始前。 */
  onRewind?: () => void
}

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  if (isEmptyReasoning(props.item)) return null
  return <div data-chat-item={props.item.id} className="contents"><MessageContent {...props} /></div>
})

function MessageContent({ item, attachmentContext, availableSkills, showStreamingDots, replyTimeInSummary, onFork, onEdit, editNote, revisionScope, onRewind, onOpenRewindMenu, continueAction, retryAction }: MessageItemProps) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} attachmentContext={attachmentContext} availableSkills={availableSkills}
        onEdit={onEdit} editNote={editNote} revisionScope={revisionScope} continueAction={continueAction}
        retryAction={retryAction} onRewind={item.pending ? undefined : onRewind} onOpenRewindMenu={onOpenRewindMenu} />
    case 'agent':
      return item.text.trim()
        ? <AgentMessage id={item.id} text={item.text} model={item.model} streaming={item.streaming === true}
          completedAtMs={replyTimeInSummary ? undefined : item.completedAtMs} showStreamingDots={showStreamingDots} onFork={onFork} />
        : null
    case 'reasoning':
      return (
        <ToolRow
          icon={item.streaming ? <ThinkingIndicator /> : <Lightbulb size={14} strokeWidth={1.75} />}
          summary={item.streaming ? t('正在思考…') : t('思考过程')}
        >
          {item.summary.trim() && (
            <div className="whitespace-pre-wrap break-words border-l border-qn-border pl-3 font-(family-name:--qn-chat-font-family) text-[length:calc(var(--qn-chat-font-size,15px)_-_1px)] leading-[1.8] text-qn-muted">
              {item.summary}
            </div>
          )}
        </ToolRow>
      )
    case 'command':
      return <CommandItem item={item} />
    case 'fileChange':
      return <FileChangeItem item={item} />
    case 'notice':
      if (item.tone) return <div role="status" className={`whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-panel px-3 py-2 text-ui-sm ${
        item.tone === 'error' ? 'text-qn-danger' : item.tone === 'warning' ? 'text-qn-warn' : 'text-qn-muted'}`}>
        {item.text}
        {!!item.images?.length && <div className="mt-1 flex flex-wrap gap-2"><ImagePreviewGroup>
          {item.images.map((src, index) => <MessageImage key={index} src={src} label={t('图片')} />)}
        </ImagePreviewGroup></div>}
      </div>
      // 本机提示（如中途切换模型）：居中细线分隔，不当作消息或工具步骤。
      return (
        <div role="status" className="flex items-center gap-3 text-ui text-qn-muted">
          <span className="h-px flex-1 bg-qn-border" aria-hidden />
          <span className="min-w-0 truncate">{item.text}</span>
          <span className="h-px flex-1 bg-qn-border" aria-hidden />
        </div>
      )
    case 'backgroundTask': {
      const label = backgroundTaskLabel(item.status)
      return (
        <ToolRow icon={<Layers size={14} aria-hidden />} summary={item.summary ? `${label} · ${item.summary}` : label}>
          {item.result && (
            <div className="qn-markdown qn-scroll max-h-72 min-w-0 overflow-y-auto wrap-anywhere border-l border-qn-border pl-3 text-qn-prose">
              <ReplyMarkdown text={item.result} streaming={false} />
            </div>
          )}
        </ToolRow>
      )
    }
    case 'subagent':
      return <SubagentDetails item={item} Markdown={ReplyMarkdown}
        renderItem={(child, showDots) => <MessageItem key={child.id} item={child} showStreamingDots={showDots} />} />
    case 'other':
      if (item.type === 'contextCompaction') {
        return <p role="status" className="text-ui text-qn-muted">{item.summary}</p>
      }
      if (item.plan) {
        return (
          <ToolRow icon={<ListChecks size={14} aria-hidden />} summary={t('提交的计划')}>
            <div className="qn-markdown min-w-0 wrap-anywhere border-l border-qn-border pl-3 text-qn-prose">
              <ReplyMarkdown text={item.plan} streaming={false} />
            </div>
          </ToolRow>
        )
      }
      if (item.toolDetails) {
        const status = item.status ?? ''
        const label = isRunning(status) ? t('进行中') : statusTone(status) === 'danger' ? t('失败') : t('已完成')
        return (
          <ToolRow icon={<ListChecks size={14} aria-hidden />} summary={item.toolDetails.name}
            trailing={<Badge tone={statusTone(status)}>{label}</Badge>}>
            <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-qn-code px-3 py-2 font-mono text-ui-sm text-qn-text">
              {item.toolDetails.result || (isRunning(status) ? t('等待输出…') : t('无输出'))}
            </pre>
          </ToolRow>
        )
      }
      return (
        <ToolRow icon={<FileText size={14} />} summary={item.type}>
          <div className="qn-scroll max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-ui text-qn-muted">{item.summary}</div>
        </ToolRow>
      )
  }
}

// 展开状态交给原生 details，避免步骤状态变化时打断用户查看。
export const ToolGroup = memo(function ToolGroup({ items }: { items: ItemView[] }) {
  const running = isGroupRunning(items)
  const commands = items.filter((item) => item.kind === 'command')
  // 分组中已结束的命令不会盖住当前思考，终端光标只表示命令正在运行。
  const thinking = items.some((item) => item.kind === 'reasoning' && item.streaming)
  const RunningIcon = items.some((item) => item.kind === 'reasoning') ? ThinkingIndicator : LoadingIcon
  return (
    <ActivityDetails summary={
      <>
        {thinking ? <ThinkingIndicator /> : commands.length ? <TerminalIcon running={isGroupRunning(commands)} />
          : running ? <RunningIcon size={14} /> : <ListChecks size={14} />}
        <span className="min-w-0 truncate">{summarizeTools(items)}</span>
      </>
    }>
      <ToolPages items={items} className="mt-1 space-y-0.5 border-l border-qn-border pl-3"
        renderItem={(item) => <MessageItem key={item.id} item={item} />} />
    </ActivityDetails>
  )
})

/** 已结束一轮的过程折叠头（"工作了 4m 56s ⌄"），展开后按原样显示思考与工具步骤。 */
export const WorkGroup = memo(function WorkGroup({
  durationMs,
  replyCompletedAtMs,
  entries,
  onFork,
}: {
  durationMs: number | null
  replyCompletedAtMs?: number
  entries: FlowEntry[]
  onFork?: (itemId: string) => (() => void) | undefined
}) {
  return (
    <ActivityDetails
      inline
      summary={<span>{workSummaryLabel(durationMs)}</span>}
      afterChevron={replyCompletedAtMs !== undefined && <ReplyTime completedAtMs={replyCompletedAtMs} className="ml-2 whitespace-nowrap text-ui-sm tabular-nums text-qn-muted" />}
    >
      <ToolPages items={entries} className="mt-2 space-y-3" renderItem={(entry) => entry.kind === 'tools'
        ? <ToolGroup key={entry.key} items={entry.items} />
        : <MessageItem key={entry.key} item={entry.item} onFork={onFork} />} />
    </ActivityDetails>
  )
})
