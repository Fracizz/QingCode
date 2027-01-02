import type { ImageSupport } from '../../../../desktop/src/renderer/src/features/composer/images'
import { ChevronDown, ChevronRight, ChevronsDownUp, CircleX, Layers, Lightbulb, ListChecks, Terminal, Workflow } from 'lucide-react'
import { outputSpeedLabel } from '@qn/codex-client'
import { backgroundTaskLabel, compactionTokensLabel, formatReplyTime, localReplyDay, parseHookNotice, subscribeToReplyDay, workSummaryLabel, type ItemView, type MessageRevisionNote, omittedImagesLabel, t, toolStepName, toolTargetLabel, translateMessage } from '@qn/codex-client'
import { useContext, useRef, useSyncExternalStore } from 'react'
import { toolStatus, toolSummary, type WorkGroupEntry } from '../chatGroups'
import { ReplyTranslation } from '../../../../desktop/src/renderer/src/components/ReplyTranslation'
import { MessageActions } from './MessageActions'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { ReplyItemContext } from '../../../../desktop/src/renderer/src/components/InlineHtmlFrame'
import { FileActionsContext, Markdown } from './MessageMarkdown'
import { CommandItem, FileChangeItem, LazyDetails, ToolPages, ToolStatusIcon } from './MessageToolDetails'
import { SubagentDetails } from './SubagentDetails'
import { ToolImages } from './ToolImages'
import { ToolKindIcon } from '../../../../desktop/src/renderer/src/components/ToolKindIcon'
import { TerminalIcon } from './TerminalIcon'
import { UserMessage, type ContinueAction, type Resend } from './UserMessage'
import { LoadingIcon, ThinkingIndicator } from './ui'

export { FileActionsContext, Markdown, type FileActions } from './MessageMarkdown'
export { diffStat } from './MessageToolDetails'
export { isLongUserText } from './UserMessage'

function ReplyTime({ completedAtMs, inline = false }: { completedAtMs: number; inline?: boolean }) {
  const day = useSyncExternalStore(subscribeToReplyDay, localReplyDay, localReplyDay)
  const time = formatReplyTime(completedAtMs, day)
  return time && <time className={`${inline ? 'shrink-0 whitespace-nowrap' : 'mb-1 block'} text-xs tabular-nums text-qn-muted`}
    dateTime={time.dateTime} title={time.full}>{time.label}</time>
}

function ToolName({ name, target }: { name: string; target?: string }) {
  const label = toolTargetLabel(target, useContext(FileActionsContext)?.cwd)
  return <>{name}{label && <> <span className="qn-mono text-qn-muted">{label}</span></>}</>
}

/** 连续工具步骤折叠后的摘要行，展开后逐条显示。 */
export function ToolGroup({ items, onQuote, trail = false }: {
  items: ItemView[]; onQuote: (text: string) => void; trail?: boolean
}) {
  const running = items.some((item) => toolStatus(item) === 'running')
  const failed = items.some((item) => toolStatus(item) === 'failed')
  // 与电脑版一致：含命令的分组用终端图标，运行中由图标动效表示；失败时随整行标红。
  const hasCommands = items.some((item) => item.kind === 'command')
  return (
    <>
      <LazyDetails className={`peer qn-tool-group${trail ? ' qn-tool-trail' : ''}${failed ? ' qn-tool-failed' : ''}`} summary={
        <summary className="qn-tool-row">
          {hasCommands ? <TerminalIcon running={running} />
            : running ? <LoadingIcon className="text-qn-accent" />
            : failed ? <CircleX size={14} className="shrink-0 text-qn-danger" aria-hidden />
              : <ListChecks size={14} className="shrink-0 text-qn-muted" aria-hidden />}
          <span className="min-w-0 flex-1 truncate">{toolSummary(items)}</span>
          <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
        </summary>
      }>
        <ToolPages items={items} className="qn-tool-group-body qn-scroll mt-1 space-y-1"
          renderItem={(item) => <MessageItem key={item.id} item={item} onQuote={onQuote} />} />
      </LazyDetails>
      {/* 展开后每张图片跟在各自的步骤下面，这里不再重复。 */}
      <div className="peer-open:hidden"><ToolImages items={items} /></div>
    </>
  )
}

export function WorkGroup({ work, onQuote }: { work: WorkGroupEntry; onQuote: (text: string) => void }) {
  const output = outputSpeedLabel(work.tokenSpeed)
  const expandable = work.entries.length > 0
  const Row = expandable ? 'summary' : 'div'
  const summary = <Row className="qn-tool-row max-w-full flex-wrap">
    <span>{workSummaryLabel(work.durationMs)}</span>
    {expandable && <ChevronDown size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />}
    {output && <span className="text-xs tabular-nums" aria-label={output}>{outputSpeedLabel(work.tokenSpeed, true)}</span>}
    {work.reply?.completedAtMs !== undefined && <ReplyTime completedAtMs={work.reply.completedAtMs} inline />}
  </Row>
  if (!expandable) return <div className="qn-tool-group qn-work-group">{summary}</div>
  return (
    <LazyDetails className="qn-tool-group qn-work-group" entryKey={work.key} summary={summary}>
      <ToolPages items={work.entries} className="space-y-2"
        renderItem={(entry) => entry.kind === 'tools'
          ? <ToolGroup key={entry.key} items={entry.items} onQuote={onQuote} />
          : <MessageItem key={entry.key} item={entry.item} onQuote={onQuote} showActions={false} />} />
    </LazyDetails>
  )
}

export function MessageItem({
  item,
  onQuote,
  agentName,
  active,
  onResend,
  imageSupport,
  onOpenRewindMenu,
  revisionScope,
  resendNote,
  submission,
  continueAction,
  retryAction,
  onFork,
  showActions = true,
  replyTimeInSummary = false,
}: {
  item: ItemView
  onQuote?: (text: string) => void
  agentName?: string
  active?: boolean
  /** 编辑并重发；不传表示这条消息现在不能改（运行中或该消息无法定位到回退边界）。 */
  onResend?: Resend
  imageSupport?: ImageSupport
  onOpenRewindMenu?: () => void
  revisionScope?: string
  /** 编辑时显示的历史回退说明。 */
  resendNote?: MessageRevisionNote
  submission?: { onCancel?: () => void; stopWaiting?: () => void }
  continueAction?: ContinueAction
  retryAction?: ContinueAction
  /** 从这条回复所在轮次分叉；仅回复消息使用。 */
  onFork?: () => void
  /** 只在每轮最后一条回复下常驻操作入口；中间的过程说明不再逐条挂「⋯」。 */
  showActions?: boolean
  replyTimeInSummary?: boolean
}) {
  const markdownRef = useRef<HTMLDivElement>(null)
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} onQuote={onQuote} onResend={item.pending ? undefined : onResend} imageSupport={imageSupport}
        resendNote={resendNote} onOpenRewindMenu={onOpenRewindMenu} revisionScope={revisionScope} submission={submission} continueAction={continueAction} retryAction={retryAction} />
    case 'agent':
      return (
        <div className="px-1 py-1" aria-label={agentName}>
          {!replyTimeInSummary && !item.streaming && item.completedAtMs !== undefined && item.text.trim() && <ReplyTime completedAtMs={item.completedAtMs} />}
          <ReplyTranslation key={item.id} item={item} mobile>
            {(text, translationAction) => <>
              <div ref={markdownRef} className="qn-reply-body qn-markdown break-words text-sm">
                <ReplyItemContext.Provider value={item.id}><Markdown text={text} streaming={item.streaming === true} /></ReplyItemContext.Provider>
              </div>
              <MessageActions text={text} model={item.model} holdRef={markdownRef} hideToolbar={!showActions || item.streaming}
                getPlainText={() => markdownRef.current?.innerText ?? text} onQuote={onQuote} translationAction={translationAction}
                onFork={item.streaming ? undefined : onFork} />
            </>}
          </ReplyTranslation>
        </div>
      )
    case 'reasoning':
      return (
        <LazyDetails className="qn-tool qn-surface px-3 py-2 text-xs" hold={{ copy: [{ label: t('复制文本'), text: () => item.summary }], onQuote }} summary={
          <summary className="qn-tool-row text-qn-muted">
            {item.streaming ? <ThinkingIndicator /> : <Lightbulb size={14} strokeWidth={1.75} aria-hidden />}
            <span>{item.streaming ? t('正在思考') : t('思考过程')}</span>
            <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
          </summary>
        }>
          <div className="mt-2 whitespace-pre-wrap break-words leading-5 text-qn-text/90">
            {item.summary || t('（暂无摘要）')}
          </div>
          <MessageActions text={item.summary} onQuote={onQuote} />
        </LazyDetails>
      )
    case 'command':
      return <CommandItem item={item} onQuote={onQuote} />
    case 'fileChange':
      return <FileChangeItem item={item} onQuote={onQuote} />
    case 'notice': {
      // Hook 每次发送都可能附带大段说明，收成一行；警告和错误仍直接显示。
      const hook = item.tone === 'info' && !item.images?.length ? parseHookNotice(item.text) : null
      if (hook) return (
        <LazyDetails className="group min-w-0 qn-surface text-xs" summary={
          <summary className="flex min-h-11 list-none items-center gap-2 px-3 py-1.5 text-qn-muted [&::-webkit-details-marker]:hidden">
            <Workflow size={14} className="shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{`${t('Hook 提示')} · ${hook.summary}`}</span>
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden />
          </summary>
        }>
          <div className="qn-scroll qn-limit-body min-w-0 border-t border-qn-divider px-3 py-2 text-qn-muted">
            <div className="mb-1 wrap-anywhere font-mono">{hook.event}</div>
            <div className="whitespace-pre-wrap wrap-anywhere text-sm">{hook.body}</div>
          </div>
        </LazyDetails>
      )
      if (item.tone) return <div role="status" className={`whitespace-pre-wrap wrap-anywhere rounded-xl bg-qn-panel px-3 py-2 text-sm ${
        item.tone === 'error' ? 'text-qn-danger' : item.tone === 'warning' ? 'text-qn-warn' : 'text-qn-muted'}`}>
        {item.text}
        {!!item.images?.length && <div className="mt-1 flex flex-wrap gap-2"><ImagePreviewGroup>
          {item.images.map((src, index) => <ImageThumbnail key={index} src={src} alt={t('图片')}
            className="h-16 w-16 rounded-xl object-cover" />)}
        </ImagePreviewGroup></div>}
      </div>
      // 本机提示（如中途切换模型）：居中细线分隔，不当作消息或工具步骤。
      return (
        <div role="status" className="flex items-center gap-3 py-1 text-xs text-qn-muted">
          <span className="h-px flex-1 bg-qn-border" aria-hidden />
          <span className="min-w-0 truncate">{item.text}</span>
          <span className="h-px flex-1 bg-qn-border" aria-hidden />
        </div>
      )
    }
    case 'backgroundTask': {
      const label = backgroundTaskLabel(item.status)
      // Claude 的后台任务通知可能把整段结果放进摘要：标题最多两行，全文收进展开区，避免一条通知占满屏幕。
      const longSummary = item.summary.length > 80 || item.summary.includes('\n')
      const body = item.result || (longSummary ? item.summary : '')
      const header = <>
        <Layers size={14} className="shrink-0" aria-hidden />
        <span className={`min-w-0 flex-1 wrap-anywhere line-clamp-2${item.result ? ' group-open:line-clamp-none' : ''}`}>
          {item.summary ? `${label} · ${item.summary}` : label}
        </span>
      </>
      const row = 'flex min-h-11 items-center gap-2 px-3 py-1.5 text-qn-muted'
      const surface = 'min-w-0 qn-surface text-xs'
      if (!body) return <div className={`${surface} ${row}`}>{header}</div>
      return (
        <LazyDetails className={`group ${surface}`} summary={
          <summary className={`${row} list-none [&::-webkit-details-marker]:hidden`}>
            {header}
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden />
          </summary>
        }>
          <div className="qn-markdown qn-scroll qn-limit-body min-w-0 wrap-anywhere border-t border-qn-divider px-3 py-2 text-sm">
            <Markdown text={body} streaming={false} />
          </div>
        </LazyDetails>
      )
    }
    case 'subagent':
      return (
        <SubagentDetails item={item} Markdown={Markdown} renderItem={(child) => (
          <FileActionsContext.Provider key={child.id} value={null}><MessageItem item={child} /></FileActionsContext.Provider>
        )} />
      )
    case 'other':
      if (item.type === 'contextCompaction') {
        const busy = item.status === 'inProgress'
        if (busy && !active) return null
        const Icon = item.status === 'failed' ? CircleX : item.status === 'interrupted' ? Terminal : ChevronsDownUp
        const tokens = compactionTokensLabel(item)
        return <div className="qn-thinking" role="status">{busy ? <LoadingIcon /> : <Icon size={14} aria-hidden />}
          <span className="min-w-0">{translateMessage(item.summary)}</span>
          {tokens && <span className="shrink-0 text-xs tabular-nums">{tokens}</span>}
        </div>
      }
      // 提交的计划：审批结束后仍能在对话里回看全文。
      if (item.plan) {
        return (
          <LazyDetails className="group qn-tool text-xs" hold={{ copy: [{ label: t('复制文本'), text: () => item.plan }], onQuote }} summary={
            <summary className="qn-tool-row list-none [&::-webkit-details-marker]:hidden">
              <ListChecks size={14} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{t('提交的计划')}</span>
              <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden />
            </summary>
          }>
            <div className="qn-tool-body qn-markdown min-w-0 wrap-anywhere"><Markdown text={item.plan} streaming={false} /></div>
            <MessageActions text={item.plan} onQuote={onQuote} />
          </LazyDetails>
        )
      }
      if (item.toolDetails) {
        const status = toolStatus(item)
        const { args, result, images, omittedImages } = item.toolDetails
        return (
          <>
            <LazyDetails className="qn-tool" hold={{ copy: [{ label: t('复制结果'), text: () => result }], onQuote }} summary={
              <summary className="qn-tool-row">
                <ToolKindIcon item={item} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate"><ToolName name={toolStepName(item)} target={item.toolDetails.target} /></span>
                <ToolStatusIcon status={status} />
                <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
              </summary>
            }>
              <div className="qn-tool-body">
                {args && <dl className="mb-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                  {args.map(([name, value]) => <div key={name} className="contents">
                    <dt className="text-qn-muted">{name}</dt>
                    <dd className="qn-mono wrap-anywhere">{value}</dd>
                  </div>)}
                </dl>}
                {(result || !(images || omittedImages)) && <pre className="qn-pre qn-scroll qn-limit-body whitespace-pre-wrap break-words">
                  {result || (status === 'running' ? t('等待输出…') : t('无输出'))}
                </pre>}
                {!!omittedImages && <div className="text-xs text-qn-muted">{omittedImagesLabel(omittedImages)}</div>}
                {result && <MessageActions text={result} onQuote={onQuote} />}
              </div>
            </LazyDetails>
            <ToolImages items={[item]} />
          </>
        )
      }
      // 其他系统提示：长文本只显示一行摘要，点开看全文（参考 Orca 手机版 notice disclosure）。
      if (item.summary.length > 80 || item.summary.includes('\n')) {
        return (
          <LazyDetails className="group qn-tool text-xs" hold={{ copy: [{ label: t('复制文本'), text: () => item.summary }], onQuote }} summary={
            <summary className="qn-tool-row list-none [&::-webkit-details-marker]:hidden">
              <span className="shrink-0 text-2xs">{item.type}</span>
              <span className="min-w-0 flex-1 truncate">{item.summary.split('\n')[0]}</span>
              <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden />
            </summary>
          }>
            <div className="qn-tool-body qn-scroll qn-limit-body whitespace-pre-wrap break-words">{item.summary}</div>
            <MessageActions text={item.summary} onQuote={onQuote} />
          </LazyDetails>
        )
      }
      return (
        <div className="qn-tool qn-tool-open text-xs">
          <div className="mb-1 text-2xs text-qn-muted">{item.type}</div>
          <div className="whitespace-pre-wrap break-words">{item.summary}</div>
          <MessageActions text={item.summary} onQuote={onQuote} />
        </div>
      )
  }
}
