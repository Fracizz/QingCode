import { memo, useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { ChartNoAxesGantt, ChevronRight, FileText, Layers, Lightbulb, ListChecks, Workflow } from 'lucide-react'
import { inputSpeedLabel, outputSpeedLabel, tokenSpeedDetails, tokenSpeedHint, type TokenSpeed } from '@qn/codex-client'
import { backgroundTaskLabel, formatReplyTime, localReplyDay, parseHookNotice, quietTurnLabel, subscribeToQuietTurn, subscribeToReplyDay, t, toolTargetLabel, translateMessage, workSummaryLabel, type ItemView, type ThreadActivity, type WorkTime, type WorkTimeline } from '@qn/codex-client'
import { cn } from '../lib/cn'
import type { SkillRef } from '../lib/attachments'
import { formatStoppedDuration, isEmptyReasoning, isGroupRunning, summarizeTools, type FlowEntry } from '../lib/turnGroups'
import type { LinkContext } from '../features/files'
import { Collapse } from './Collapse'
import { LoadingIcon } from './LoadingIcon'
import { ThinkingIndicator } from './ThinkingIndicator'
import { CurrentTurnElapsed, TurnElapsed, TurnStartContext } from './TurnElapsed'
import { TerminalIcon } from './TerminalIcon'
import { MessageActions } from './MessageActions'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { ReplyMarkdown } from './MessageMarkdown'
import { ActivityDetails, CommandItem, FileChangeItem, isRunning, statusTone, StepDuration, ToolPages, ToolRow } from './MessageToolDetails'
import { SubagentDetails } from './SubagentDetails'
import type { ImageSupport } from '../features/composer/images'
import { UserMessage, type ContinueAction, type EditMessage } from './UserMessage'
import { useMessageFileContext } from './useMessageFileContext'
import { WORK_TIME_MIN_MS, WorkTimeBar, WorkTimeLegend } from './WorkTime'
import { WorkTimelineChart } from './WorkTimelineChart'
import { Badge } from './ui'

export { ReplyMarkdown } from './MessageMarkdown'

function ReplyTime({ completedAtMs, className }: { completedAtMs: number; className?: string }) {
  const day = useSyncExternalStore(subscribeToReplyDay, localReplyDay, localReplyDay)
  const time = formatReplyTime(completedAtMs, day)
  return time && <time className={className} dateTime={time.dateTime} data-qn-tip={time.full}>{time.label}</time>
}

function AgentMessage({ id, text, model, streaming, completedAtMs, showStreamingDots, onReply, onFork }: {
  id: string; text: string; model?: string; streaming: boolean; completedAtMs?: number; showStreamingDots?: boolean
  onReply?: (text: string) => void
  onFork?: (itemId: string) => (() => void) | undefined
}) {
  const content = useRef<HTMLDivElement>(null)
  return (
    <div className="group/msg">
      <div ref={content} className={cn('qn-markdown break-words font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-prose', streaming && showStreamingDots && 'qn-streaming')}>
        <ReplyMarkdown text={text} streaming={streaming} />
      </div>
      {!streaming && <MessageActions markdown={text} contentRef={content} model={model} onReply={onReply} onContinue={onFork?.(id)}
        time={completedAtMs !== undefined && <ReplyTime completedAtMs={completedAtMs} className="ml-1 tabular-nums" />} />}
    </div>
  )
}

export function TurnProgress({ activity, backgroundLabel, onBackground, waitDeadline, stalled, command, since, tokenSpeed }: {
  tokenSpeed?: TokenSpeed
  activity?: ThreadActivity; backgroundLabel?: string; waitDeadline?: number; stalled?: string | null
  /** 打开后台任务详情，只在显示 backgroundLabel 时可点。 */
  onBackground?: () => void
  /** 正在运行的命令，压成一行。 */
  command?: string
  /** 本轮开始的时间。 */
  since?: number
}) {
  const subscribe = useCallback((notify: () => void) => subscribeToQuietTurn(waitDeadline, notify), [waitDeadline])
  const waiting = useSyncExternalStore(subscribe, () => quietTurnLabel(waitDeadline))
  const paused = activity === 'input' || activity === 'pending'
  const message = activity === 'input' ? t('等待输入…') : activity === 'pending' ? t('等待审批…') : stalled ?? waiting ?? backgroundLabel
  const runningCommand = message === undefined ? command : undefined
  const output = !paused && !message && outputSpeedLabel(tokenSpeed)
  const input = !paused && !message && inputSpeedLabel(tokenSpeed)
  return (
    <div className="qn-message-activity @container flex min-w-0 items-start gap-2 text-ui leading-6 text-qn-muted">
      <span aria-hidden="true" className="inline-flex h-[1lh] shrink-0 items-center"><ThinkingIndicator paused={paused} /></span>
      {/* 只播报阶段变化，命令和每秒跳动的用时不进读屏。 */}
      <span role="status" className={runningCommand ? 'shrink-0' : 'min-w-0 whitespace-pre-wrap wrap-anywhere'}>
        {runningCommand ? t('正在运行') : translateMessage(message ?? t('正在处理…'))}
      </span>
      {onBackground && message !== undefined && message === backgroundLabel && <button type="button"
        className="qn-button-subtle qn-button-quiet qn-button-xs -ml-1 inline-flex shrink-0 items-center gap-0.5 text-qn-muted"
        onClick={onBackground}>{t('查看任务')}<ChevronRight size={12} aria-hidden /></button>}
      {runningCommand && <code className="min-w-0 truncate font-mono text-ui-sm text-qn-text/90" data-qn-tip={runningCommand}
        data-qn-tip-align="start" data-qn-tip-size="compact">{runningCommand}</code>}
      {since !== undefined && !paused && <TurnElapsed since={since} />}
      {output && <span className="hidden shrink-0 text-ui-sm tabular-nums @sm:inline">{output}</span>}
      {input && !runningCommand && <span className="hidden shrink-0 text-ui-sm tabular-nums @2xl:inline">{input}</span>}
    </div>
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
  onFork?: (itemId: string) => (() => void) | undefined
  onEdit?: EditMessage
  imageSupport?: ImageSupport
  revisionScope?: string
  continueAction?: ContinueAction
  retryAction?: ContinueAction
  /** 回复整条 Agent 消息；不传时不显示入口。 */
  onReply?: (text: string) => void
  /** 重发会分出新会话时的说明；有值时编辑框里常驻显示。 */
  editNote?: string
  /** 由用户在原终端另选历史消息和恢复范围。 */
  onOpenRewindMenu?: () => void
  /** 把文件回到这条消息所在轮次开始前。 */
  onRewind?: () => void
}

/**
 * 消息流条目统一间隔 24px（space-y-6）。消息下方的操作条高 24px，用负外边距收进这段间隔，
 * 有无操作条的条目因此间距一致。子代理等内嵌内容不在此列，按各自容器排布。
 */
export const messageSpacing = (item: ItemView) =>
  item.kind === 'agent' || item.kind === 'user' ? '[--qn-message-actions-overlap:-1.5rem]' : undefined

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  if (isEmptyReasoning(props.item)) return null
  return <div data-chat-item={props.item.id} className="contents"><MessageContent {...props} /></div>
})

function MessageContent({ item, attachmentContext, availableSkills, showStreamingDots, onReply, onFork, onEdit, imageSupport, editNote, revisionScope, onRewind, onOpenRewindMenu, continueAction, retryAction }: MessageItemProps) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} attachmentContext={attachmentContext} availableSkills={availableSkills}
        onEdit={onEdit} imageSupport={imageSupport} editNote={editNote} revisionScope={revisionScope} continueAction={continueAction}
        retryAction={retryAction} onRewind={item.pending ? undefined : onRewind} onOpenRewindMenu={onOpenRewindMenu} />
    case 'agent':
      return item.text.trim()
        ? <AgentMessage id={item.id} text={item.text} model={item.model} streaming={item.streaming === true}
          completedAtMs={item.completedAtMs} showStreamingDots={showStreamingDots} onReply={onReply} onFork={onFork} />
        : null
    case 'reasoning':
      return (
        <ToolRow
          icon={item.streaming ? <ThinkingIndicator /> : <Lightbulb size={14} strokeWidth={1.75} />}
          summary={item.streaming ? <>{t('正在思考…')}<CurrentTurnElapsed className="ml-2" /></> : t('思考过程')}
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
    case 'notice': {
      // Hook 每次发送都可能附带大段说明，收成一行；警告和错误仍直接显示。
      const hook = item.tone === 'info' && !item.images?.length ? parseHookNotice(item.text) : null
      if (hook) return (
        <ToolRow icon={<Workflow size={14} aria-hidden />} summary={`${t('Hook 提示')} · ${hook.summary}`}>
          <div className="qn-scroll max-h-72 min-w-0 overflow-y-auto border-l border-qn-border pl-3 text-ui-sm text-qn-muted">
            <div className="mb-1 wrap-anywhere font-mono">{hook.event}</div>
            <div className="whitespace-pre-wrap wrap-anywhere">{hook.body}</div>
          </div>
        </ToolRow>
      )
      if (item.tone) return <div role="status" className={`whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-panel px-3 py-2 text-ui-sm ${
        item.tone === 'error' ? 'text-qn-danger' : item.tone === 'warning' ? 'text-qn-warn' : 'text-qn-muted'}`}>
        {item.text}
        {!!item.images?.length && <div className="mt-1 flex flex-wrap gap-2"><ImagePreviewGroup>
          {item.images.map((src, index) => <MessageImage key={index} src={src} label={t('图片')} />)}
        </ImagePreviewGroup></div>}
      </div>
      // 本机提示（如中途切换模型）：居中小字，不当作消息或工具步骤。
      return <div role="status" className="truncate text-center text-ui-sm text-qn-muted">{item.text}</div>
    }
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
      // 子代理的对话里也会出现「正在思考」，不能沿用主对话的用时。
      return <TurnStartContext.Provider value={undefined}><SubagentDetails item={item} Markdown={ReplyMarkdown}
        renderItem={(child, showDots) => <MessageItem key={child.id} item={child} showStreamingDots={showDots} />} /></TurnStartContext.Provider>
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
          <ToolRow icon={<ListChecks size={14} aria-hidden />} summary={<ToolName {...item.toolDetails} />}
            trailing={<><Badge tone={statusTone(status)}>{label}</Badge><StepDuration item={item} /></>}>
            <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-qn-code px-3 py-2 font-mono text-ui-sm text-qn-text">
              {item.toolDetails.result || (isRunning(status) ? t('等待输出…') : t('无输出'))}
            </pre>
          </ToolRow>
        )
      }
      return (
        <ToolRow icon={<FileText size={14} />} summary={item.type} trailing={<StepDuration item={item} />}>
          <div className="qn-scroll max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-ui text-qn-muted">{item.summary}</div>
        </ToolRow>
      )
  }
}

function ToolName({ name, target }: { name: string; target?: string }) {
  const label = toolTargetLabel(target, useMessageFileContext()?.cwd)
  return <>{name}{label && <> <code className="font-mono text-ui-sm text-qn-text/90">{label}</code></>}</>
}

// 展开状态交给原生 details，避免步骤状态变化时打断用户查看。
export const ToolGroup = memo(function ToolGroup({ items }: { items: ItemView[] }) {
  const commands = items.filter((item) => item.kind === 'command')
  // 实时思考和用时由下方的进度行显示，组头只反映工具步骤，免得图标和用时随思考来回切换。
  const running = isGroupRunning(items.filter((item) => item.kind !== 'reasoning'))
  return (
    <ActivityDetails summary={
      <>
        {commands.length ? <TerminalIcon running={isGroupRunning(commands)} />
          : running ? <LoadingIcon size={14} /> : <ListChecks size={14} />}
        <span className="min-w-0 truncate">{summarizeTools(items)}</span>
      </>
    }>
      <ToolPages items={items} className="mt-1 space-y-0.5 border-l border-qn-border pl-3"
        renderItem={(item) => <MessageItem key={item.id} item={item} />} />
    </ActivityDetails>
  )
})

function SpeedDetails({ speed }: { speed: TokenSpeed }) {
  const hint = tokenSpeedHint(speed)
  return <div className="mt-2 max-w-2xl text-ui-sm text-qn-muted">
    <dl className="grid gap-x-6 gap-y-1 @md:grid-cols-2">
      {tokenSpeedDetails(speed).map(({ label, value }) => <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-2">
        <dt>{label}</dt>
        <dd className="tabular-nums text-qn-text">{value}</dd>
      </div>)}
    </dl>
    {hint && <p className="mt-2 text-ui-xs leading-5">{hint}</p>}
  </div>
}

/** 已结束一轮的过程折叠头（"工作了 4m 56s ⌄"），展开后按原样显示思考与工具步骤。 */
export const WorkGroup = memo(function WorkGroup({
  durationMs,
  tokenSpeed,
  time,
  timeline,
  entries,
  onReply,
  onFork,
}: {
  durationMs: number | null
  tokenSpeed?: TokenSpeed
  /** 步骤计时齐全时，按思考、命令、工具和子代理拆开的用时。 */
  time?: WorkTime
  timeline?: WorkTimeline
  entries: FlowEntry[]
  onReply?: (text: string) => void
  onFork?: (itemId: string) => (() => void) | undefined
}) {
  const shown = durationMs !== null && durationMs >= WORK_TIME_MIN_MS ? time : undefined
  const [chart, setChart] = useState(false)
  const output = outputSpeedLabel(tokenSpeed)
  const input = inputSpeedLabel(tokenSpeed)
  return (
    <ActivityDetails
      inline
      summaryClassName="max-w-full"
      summary={<>
        <span className="shrink-0">{workSummaryLabel(durationMs)}</span>
        {shown && <span className={cn('inline-flex', output && '@max-sm:hidden')}><WorkTimeBar time={shown} /></span>}
        {output && <span className="ml-1 min-w-0 truncate text-ui-sm tabular-nums">
          <span className="@max-sm:hidden">{output}</span>
          <span className="@sm:hidden">{outputSpeedLabel(tokenSpeed, true)}</span>
        </span>}
        {input && <span className="ml-2 hidden shrink-0 text-ui-sm tabular-nums @2xl:inline">{input}</span>}
      </>}
    >
      {tokenSpeed && <SpeedDetails speed={tokenSpeed} />}
      {shown && <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <WorkTimeLegend time={shown} />
        {timeline && <button type="button" aria-expanded={chart} onClick={() => setChart(!chart)}
          className="qn-button-subtle qn-button-quiet qn-button-xs inline-flex items-center gap-1 text-qn-muted">
          <ChartNoAxesGantt size={13} aria-hidden />{chart ? t('收起时间线') : t('步骤时间线')}
        </button>}
      </div>}
      {shown && timeline && <Collapse open={chart}><WorkTimelineChart timeline={timeline} /></Collapse>}
      {entries.length > 0 && <ToolPages items={entries} className="mt-2 space-y-6" renderItem={(entry) => entry.kind === 'tools'
        ? <ToolGroup key={entry.key} items={entry.items} />
        : isEmptyReasoning(entry.item) ? null
          // 折叠区会裁掉溢出内容，末条的操作条按实际高度占位。
          : <div key={entry.key} className={cn(messageSpacing(entry.item), 'last:[--qn-message-actions-overlap:0px]')}><MessageItem item={entry.item} onReply={onReply} onFork={onFork} /></div>} />}
    </ActivityDetails>
  )
})
