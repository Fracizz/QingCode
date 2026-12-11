// 派发任务卡的悬浮详情（参照 Orca 的执行方行 hover card）：悬停整张卡看完整任务说明与运行明细，操作按钮不在触发区内。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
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

export function TaskHoverDetails({ task, workerName, groupSize }: { task: DelegatedTask; workerName: string; groupSize?: number }) {
  // 卡片打开期间不再走秒表：用时取打开那一刻，避免整张卡每秒重渲染打断选中文字。
  const [now] = useState(() => Date.now())
  const rows = taskDetailRows(task, now, groupSize)
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <DelegationStatusIcon status={task.status} />
        <AgentIcon agent={task.agent} size={12} />
        <span className="min-w-0 truncate font-semibold text-qn-text">{workerName}</span>
        <span className="shrink-0 text-ui-xs text-qn-muted">{agentLabel(task.agent)}</span>
        <span className="flex-1" />
        <span className={cn('shrink-0 text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{statusLabel(task.status)}</span>
      </div>
      <p className="font-medium wrap-anywhere text-qn-text">{taskTitle(task.prompt, task.title)}</p>
      <PromptBlock prompt={task.prompt} />
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui-xs">
        {rows.map((row) => (
          <div key={row.key} className="contents">
            <dt className="text-qn-muted">{row.label}</dt>
            <dd className={cn('min-w-0 select-text', row.wrap ? 'whitespace-pre-line wrap-anywhere' : 'truncate', row.tone ? toneClass[row.tone] : 'text-qn-text')}
              data-qn-tip={row.wrap ? undefined : row.value}>
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function PromptBlock({ prompt }: { prompt: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <div className="relative rounded-md border border-qn-border bg-qn-bg/60">
      <p className="qn-scroll max-h-48 select-text overflow-auto overscroll-contain whitespace-pre-wrap wrap-anywhere py-1.5 pl-2 pr-8 text-ui-sm text-qn-text">
        {prompt}
      </p>
      <IconButton size="sm" className="absolute right-1 top-1" label={copied ? t('已复制任务说明') : t('复制任务说明')}
        onClick={(event) => {
          void copyText(prompt, event.currentTarget).then((ok) => {
            if (!ok) return
            setCopied(true)
            clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 1500)
          })
        }}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </IconButton>
    </div>
  )
}
