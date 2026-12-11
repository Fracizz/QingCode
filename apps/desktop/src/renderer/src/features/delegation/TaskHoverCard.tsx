// 派发任务卡的悬浮详情（参照 Orca 的执行方行 hover card）：悬停整张卡看结果或任务说明与运行明细，操作按钮不在触发区内。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { ReplyMarkdown } from '../../components/MessageMarkdown'
import { HoverCard } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { copyText } from '../../lib/clipboard'
import { statusLabel, taskDetailRows, taskTitle, type TaskDetailRow } from './delegationModel'
import { DelegationStatusIcon } from './DelegationStatusIcon'

const toneClass: Record<NonNullable<TaskDetailRow['tone']>, string> = {
  warn: 'text-qn-warn',
  danger: 'text-qn-danger',
  ok: 'text-qn-ok',
}

export function TaskHoverCard({ task, workerName, groupSize, disabled, side, trigger }: {
  task: DelegatedTask
  workerName: string
  groupSize?: number
  disabled?: boolean
  side?: 'top' | 'right'
  trigger: ReactNode
}) {
  return (
    <HoverCard trigger={trigger} disabled={disabled} side={side} className="w-[26rem] max-w-[calc(100vw-1rem)] p-3 text-ui-sm">
      <TaskHoverDetails task={task} workerName={workerName} groupSize={groupSize} />
    </HoverCard>
  )
}

/** 卡片主体（触发区）的交互属性：能打开执行方对话时作为按钮，否则仅可聚焦以便键盘预览。 */
export function cardBodyProps(onOpen: (() => void) | undefined, label: string) {
  return {
    tabIndex: 0,
    role: onOpen ? 'button' : undefined,
    'aria-label': onOpen ? label : undefined,
    onClick: onOpen,
    onKeyDown: onOpen ? (event: KeyboardEvent) => {
      if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault()
      onOpen()
    } : undefined,
  }
}

// 明细里合成一行显示的短数据。
const STAT_KEYS = new Set(['changes', 'turns', 'elapsed'])
const TAB_CLASS = 'qn-press h-6 whitespace-nowrap rounded-md px-2 text-ui-xs text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-pressed:bg-qn-segment-thumb aria-pressed:font-semibold aria-pressed:text-qn-segment-text'

export function TaskHoverDetails({ task, workerName, groupSize }: { task: DelegatedTask; workerName: string; groupSize?: number }) {
  // 卡片打开期间不再走秒表：用时取打开那一刻，避免整张卡每秒重渲染打断选中文字。
  const [now] = useState(() => Date.now())
  const result = task.result?.trim()
  // 结果和任务说明二选一显示，有结果时默认看结果，卡片高度减半。
  const [view, setView] = useState<'result' | 'prompt'>(result ? 'result' : 'prompt')
  const rows = taskDetailRows(task, now, groupSize).filter((row) => row.key !== 'result')
  const stats = rows.filter((row) => STAT_KEYS.has(row.key))
  const details = rows.filter((row) => !STAT_KEYS.has(row.key))
  const shown = result && view === 'result' ? 'result' : 'prompt'
  return (
    <div className="flex max-h-[min(34rem,80vh)] min-w-0 flex-col gap-2">
      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        <DelegationStatusIcon status={task.status} />
        <AgentIcon agent={task.agent} size={12} />
        <span className="min-w-0 truncate font-semibold text-qn-text">{workerName}</span>
        <span className="shrink-0 text-ui-xs text-qn-muted">{agentLabel(task.agent)}</span>
        <span className="flex-1" />
        <span className={cn('shrink-0 text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{statusLabel(task.status)}</span>
      </div>
      <p className="line-clamp-2 shrink-0 font-medium wrap-anywhere text-qn-text">{taskTitle(task.prompt, task.title)}</p>
      <div className="flex min-h-0 flex-col gap-1">
        <div className="flex shrink-0 items-center gap-1">
          {result ? (
            <div role="group" aria-label={t('查看内容')} className="flex items-center gap-0.5 rounded-lg bg-qn-segment-track p-0.5">
              <button type="button" className={TAB_CLASS} aria-pressed={shown === 'result'} onClick={() => setView('result')}>{t('结果')}</button>
              <button type="button" className={TAB_CLASS} aria-pressed={shown === 'prompt'} onClick={() => setView('prompt')}>{t('任务说明')}</button>
            </div>
          ) : <span className="text-ui-xs text-qn-muted">{t('任务说明')}</span>}
          <span className="flex-1" />
          <CopyButton text={shown === 'result' ? result! : task.prompt} kind={shown} />
        </div>
        <div className="qn-scroll min-h-0 overflow-auto overscroll-contain rounded-md border border-qn-border bg-qn-bg/60 px-2.5 py-1.5">
          {shown === 'result' ? (
            <div className="qn-markdown min-w-0 select-text wrap-anywhere text-ui-sm text-qn-prose">
              <ReplyMarkdown text={result!} streaming={false} />
            </div>
          ) : (
            <p className="select-text whitespace-pre-wrap wrap-anywhere text-ui-sm text-qn-text">{task.prompt}</p>
          )}
        </div>
      </div>
      <dl className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui-xs">
        {details.map((row) => (
          <div key={row.key} className="contents">
            <dt className="text-qn-muted">{row.label}</dt>
            <dd className={cn('min-w-0 select-text', row.wrap ? 'line-clamp-4 whitespace-pre-line wrap-anywhere' : 'truncate', row.tone ? toneClass[row.tone] : 'text-qn-text')}
              data-qn-tip={row.wrap ? undefined : row.value}>
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
      {stats.length > 0 && (
        <p className="flex shrink-0 flex-wrap gap-x-3 text-ui-xs text-qn-muted">
          {stats.map((row) => <span key={row.key}>{row.label} <span className="text-qn-text">{row.value}</span></span>)}
        </p>
      )}
    </div>
  )
}

function CopyButton({ text, kind }: { text: string; kind: 'result' | 'prompt' }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const label = kind === 'result'
    ? copied ? t('已复制结果') : t('复制结果')
    : copied ? t('已复制任务说明') : t('复制任务说明')
  return (
    <IconButton size="sm" label={label}
      onClick={(event) => {
        void copyText(text, event.currentTarget).then((ok) => {
          if (!ok) return
          setCopied(true)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 1500)
        })
      }}>
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </IconButton>
  )
}
