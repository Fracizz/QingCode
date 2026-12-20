import { useMemo, type ReactNode } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, CircleAlert, FileDiff, MessageCircleMore, ShieldAlert } from 'lucide-react'
import { AGENT_CAPABILITIES, basename, isAbsolutePath, t, translateMessage } from '@qn/codex-client'
import { CommandDetails } from '../../components/MessageToolDetails'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { Badge } from '../../components/ui'
import { cn } from '../../lib/cn'
import { pendingSendKey, useCodex } from '../../store/codex'
import type { ChatAddress } from '../../store/codexState'
import { useUi } from '../../store/ui'
import { openDiff, openFile } from '../workspace/openers'
import { turnDelivery, unansweredDeliveryQuestions, type DeliveryAttention, type DeliveryView } from './turnDeliveryModel'

const rowClass = 'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-start text-ui-sm hover:bg-qn-hover'
const checkTones = { running: 'accent', passed: 'ok', failed: 'danger' } as const

function DeliverySection({ label, children }: { label: string; children: ReactNode }) {
  return <section>
    <h3 className="mb-0.5 px-1.5 text-ui-xs font-medium text-qn-muted">{label}</h3>
    {children}
  </section>
}

export function TurnDeliveryCard({ chat, view, attention, cwd, turnError, onAttention, onQuestion, subagents, backgroundTasks }: {
  chat: ChatAddress
  view?: DeliveryView
  attention: readonly DeliveryAttention[]
  cwd: string
  turnError?: string
  onAttention: (key: string) => void
  onQuestion: (itemId: string) => void
  subagents?: ReactNode
  backgroundTasks?: ReactNode
}) {
  const collapsed = useUi((state) => state.turnDeliveryCollapsed)
  const toggleCollapsed = useUi((state) => state.toggleTurnDelivery)
  const asyncQuestions = AGENT_CAPABILITIES[chat.agent].asyncQuestions
  const queue = useCodex((state) => asyncQuestions ? state.pendingSends[pendingSendKey(chat)] : undefined)
  const questions = useMemo(() => asyncQuestions && view?.items ? unansweredDeliveryQuestions(view.items, queue) : [],
    [asyncQuestions, view?.items, queue])
  const { files, checks } = useMemo(() => turnDelivery(view, cwd), [view, cwd])
  const attentionCount = attention.length + questions.length + (turnError ? 1 : 0)
  const hasAttention = attentionCount > 0
  const failedChecks = checks.filter(({ status }) => status === 'failed').length
  if (!hasAttention && files.length === 0 && checks.length === 0 && !subagents && !backgroundTasks) return null

  function renderFile({ path, diff }: (typeof files)[number]) {
    const label = basename(path) || path
    const absolute = isAbsolutePath(path)
    const action = diff ? t('打开本轮差异') : cwd ? t('与 HEAD 对比') : t('打开文件')
    return <li key={path}>
      <button type="button" disabled={!absolute} className={`${rowClass} disabled:text-qn-muted disabled:hover:bg-transparent`}
        data-qn-tip={path} aria-label={`${action} · ${path}`} onClick={() => {
          if (diff) openDiff({ targetId: chat.targetId, cwd, path, diff, mode: 'text' })
          else if (cwd) openDiff({ targetId: chat.targetId, cwd, path, mode: 'worktree' })
          else openFile({ targetId: chat.targetId, path })
        }}>
        <FileDiff size={13} className="shrink-0 text-qn-muted" aria-hidden />
        <span className="flex-1 truncate" dir="auto">{label}</span>
        {absolute && <ArrowUpRight size={12} className="shrink-0 text-qn-muted" aria-hidden />}
      </button>
    </li>
  }

  return <aside aria-label={t('本轮交付')} className={cn('qn-scroll absolute right-6 top-4 z-10 overflow-y-auto overscroll-contain rounded-lg bg-qn-card shadow-(--qn-card-shadow) [max-height:calc(100%_-_2rem)]',
    collapsed ? 'max-w-60 p-1' : 'w-60 p-2.5')}>
    <h2 className={cn('text-ui-sm font-semibold text-qn-text', !collapsed && 'mb-1')}>
      <button type="button" className={rowClass} aria-expanded={!collapsed} data-qn-tip={collapsed ? t('展开') : t('收起')} onClick={toggleCollapsed}>
        <span className="flex-1 truncate">{t('本轮交付')}</span>
        {/* 收起后仍要看得到需要处理的事项。 */}
        {collapsed && hasAttention && <Badge tone="warn">{t('{count} 项待处理', { count: attentionCount })}</Badge>}
        {collapsed && failedChecks > 0 && <Badge tone="danger">{t('{count} 项失败', { count: failedChecks })}</Badge>}
        {collapsed ? <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
          : <ChevronDown size={12} className="shrink-0 text-qn-muted" aria-hidden />}
      </button>
    </h2>
    {!collapsed && <div className="space-y-2.5">
      {hasAttention && <DeliverySection label={t('待处理')}>
        {attention.map(({ key, question, title: source }) => {
          const label = question ? t('待回答') : t('待审批')
          const Icon = question ? MessageCircleMore : ShieldAlert
          const title = translateMessage(source) || label
          return <button key={key} type="button" className={rowClass} data-qn-tip={title} onClick={() => onAttention(key)}>
            <Icon size={13} className="shrink-0 text-qn-warn" aria-hidden />
            <span className="flex-1 truncate">{title}</span>
            <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
          </button>
        })}
        {questions.map(({ itemId, text }) => <button key={itemId} type="button" className={rowClass} data-qn-tip={text} onClick={() => onQuestion(itemId)}>
          <MessageCircleMore size={13} className="shrink-0 text-qn-warn" aria-hidden />
          <span className="flex-1 truncate">{text || t('待回答')}</span>
          <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
        </button>)}
        {turnError && <button type="button" className={`${rowClass} text-qn-danger`} onClick={() => onAttention('turn-error')}>
          <CircleAlert size={13} className="shrink-0" aria-hidden />
          <span className="flex-1 truncate">{t('本轮失败')}</span>
          <ChevronRight size={12} className="shrink-0" aria-hidden />
        </button>}
      </DeliverySection>}
      {subagents}
      {backgroundTasks}
      {files.length > 0 && <DeliverySection label={t('文件改动 · {count}', { count: files.length })}>
        <ul>{files.slice(0, 3).map(renderFile)}</ul>
        {files.length > 3 && <details className="qn-details">
          <summary className={`${rowClass} list-none text-qn-muted [&::-webkit-details-marker]:hidden`}>
            <ChevronRight size={12} className="shrink-0 [[open]>&]:rotate-90" aria-hidden />{t('其余 {count} 个文件', { count: files.length - 3 })}
          </summary>
          <ul>{files.slice(3).map(renderFile)}</ul>
        </details>}
      </DeliverySection>}
      {checks.length > 0 && <DeliverySection label={t('验证')}>
        {checks.map(({ command, label, status }) => <PopoverRoot key={`${command.id}:${label}`}>
          <PopoverTrigger asChild>
            <button type="button" className={rowClass} data-qn-tip={label}>
              <code className="flex-1 truncate" dir="ltr">{label}</code>
              <Badge tone={checkTones[status]}>
                {status === 'running' ? t('运行中') : status === 'passed' ? t('通过') : t('失败')}
              </Badge>
            </button>
          </PopoverTrigger>
          <PopoverContent side="left" hideWhenDetached aria-label={t('命令输出')}
            className="qn-chat-float qn-scroll max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto p-3">
            <CommandDetails item={command} running={status === 'running'} />
          </PopoverContent>
        </PopoverRoot>)}
      </DeliverySection>}
    </div>}
  </aside>
}
