import { useMemo, type ReactNode } from 'react'
import { ArrowUpRight, ChevronRight, CircleAlert, FileDiff, Layers, MessageCircleMore, ShieldAlert } from 'lucide-react'
import { AGENT_CAPABILITIES, basename, changeKindLabel, countDiffLines, t, translateMessage } from '@qn/codex-client'
import { BackgroundTasksPanel } from '../../components/BackgroundTasksPanel'
import type { BackgroundTasksState } from '../../components/backgroundTasksState'
import { Collapse } from '../../components/Collapse'
import { CommandDetails } from '../../components/MessageToolDetails'
import { ChangeKindBadge } from '../../components/PatchView'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { Badge } from '../../components/ui'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { cn } from '../../lib/cn'
import { pendingSendKey, useCodex } from '../../store/codex'
import type { ChatAddress } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useDismissedQuestions } from '../../store/threadAttention'
import { useUi } from '../../store/ui'
import { repoKey } from '../git/gitModel'
import { useGit } from '../git/gitStore'
import { LineStats } from '../git/LineStats'
import { openReview } from '../workspace/openers'
import { unansweredDeliveryQuestions, type DeliverySummary, type DeliveryAttention, type DeliveryView } from './turnDeliveryModel'
import { deliveryCardStyle } from './useDeliveryFits'
import { reviewChat, reviewFiles } from './useReviewSync'

const rowClass = 'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-start text-ui-sm hover:bg-qn-hover'
const checkTones = { running: 'accent', passed: 'ok', failed: 'danger' } as const

function DeliverySection({ label, trailing, children }: { label: string; trailing?: ReactNode; children: ReactNode }) {
  return <section>
    <div className="mb-0.5 flex items-center gap-1.5 px-1.5 text-ui-xs text-qn-muted">
      <h3 className="font-medium">{label}</h3>
      {trailing}
    </div>
    {children}
  </section>
}

/** 对话概览卡片。卡片上不写名称，设置里用「对话概览卡片」。 */
export function TurnDeliveryCard({ chat, view, delivery, attention, cwd, turnError, onAttention, onQuestion, subagents, backgroundTasks, partial }: {
  chat: ChatAddress
  view?: DeliveryView
  delivery: DeliverySummary
  attention: readonly DeliveryAttention[]
  cwd: string
  turnError?: string
  onAttention: (key: string) => void
  onQuestion: (itemId: string) => void
  subagents?: ReactNode
  backgroundTasks?: BackgroundTasksState | null
  /** 还有更早的消息没加载，文件和验证不完整。 */
  partial?: boolean
}) {
  const chatWidth = useUi((state) => state.chatWidth)
  // 窄窗里已打开的详情随窗口一起切回概览，关闭详情后恢复用户的折叠偏好。
  const collapsed = useUi((state) => state.turnDeliveryCollapsed) && !backgroundTasks?.selectedTask
  const toggleCollapsed = useUi((state) => state.toggleTurnDelivery)
  const gitKey = repoKey(chat.targetId, cwd)
  const inRepo = useGit((state) => !!state.repos[gitKey]?.branchStatus)
  const asyncQuestions = AGENT_CAPABILITIES[chat.agent].asyncQuestions
  const queue = useCodex((state) => asyncQuestions ? state.pendingSends[pendingSendKey(chat)] : undefined)
  const dismissed = useDismissedQuestions(chat)
  const questions = useMemo(() => asyncQuestions && view?.items ? unansweredDeliveryQuestions(view.items, queue, dismissed) : [],
    [asyncQuestions, view?.items, queue, dismissed])
  const { files, checks } = delivery
  const stats = useMemo(() => files.map(({ diff }) => diff === undefined ? null : countDiffLines(diff)), [files])
  // 有文件没有记录到内容时，合计会偏小，不显示。
  const total = stats.every((stat) => stat !== null)
    ? stats.reduce((sum, { added, removed }) => ({ added: sum.added + added, removed: sum.removed + removed }), { added: 0, removed: 0 }) : null
  const fileContext = useMemo(() => ({ targetId: chat.targetId, cwd }), [chat.targetId, cwd])
  const attentionCount = attention.length + questions.length + (turnError ? 1 : 0)
  const hasAttention = attentionCount > 0
  const failedChecks = checks.filter(({ status }) => status === 'failed').length
  if (!hasAttention && files.length === 0 && checks.length === 0 && !subagents && !backgroundTasks) return null
  // 收起后没有名称，用最主要的一项内容说明卡片里有什么。
  const outline = files.length ? t('{count} 个文件改动', { count: files.length }) : checks.length ? t('验证')
    : subagents ? t('子代理') : ''

  const review = (path?: string) => openReview({
    targetId: chat.targetId, cwd, chat: reviewChat(chat), path, files: reviewFiles(chat, files),
  })

  // 整体审阅后通常接着暂存、提交，直接进源代码管理。读不到 Git 状态时面板是空的，仍打开改动审阅。
  const reviewAll = async () => {
    // 底栏和文件树都没查过时，状态为空不代表不是仓库，先查一次。
    if (!inRepo) await useGit.getState().refreshBranch(chat.targetId, cwd)
    if (useGit.getState().repos[gitKey]?.branchStatus) useDock.getState().showTool('git')
    else review()
  }

  function renderFile({ path, kind }: (typeof files)[number]) {
    const stat = stats[files.findIndex((file) => file.path === path)]
    return <li key={path}>
      <button type="button" className={rowClass} data-qn-tip={path} onClick={() => review(path)}
        aria-label={[t('审阅 {path}', { path }), changeKindLabel(kind), stat?.added && `+${stat.added}`, stat?.removed && `−${stat.removed}`].filter(Boolean).join(' ')}>
        <FileDiff size={14} className="shrink-0 text-qn-muted" aria-hidden />
        <span className="flex-1 truncate" dir="auto">{basename(path) || path}</span>
        <ChangeKindBadge kind={kind} />
        <LineStats added={stat?.added} removed={stat?.removed} />
      </button>
    </li>
  }

  return <aside aria-label={t('对话概览')} style={deliveryCardStyle(chatWidth)} className={cn('qn-floating-card qn-scroll absolute top-4 z-10 overflow-y-auto overscroll-contain rounded-lg bg-qn-card shadow-(--qn-card-shadow) [interpolate-size:allow-keywords] [max-height:calc(100%_-_2rem)] motion-safe:transition-[width,padding] motion-safe:duration-(--qn-motion-medium)',
    collapsed ? 'w-max max-w-(--qn-delivery-width) p-1' : 'w-(--qn-delivery-width) p-2.5')}>
    <div className="flex justify-end">
      <button type="button" className={cn(rowClass, !collapsed && 'min-h-5 w-auto')} aria-expanded={!collapsed}
        aria-label={collapsed ? undefined : t('收起')} data-qn-tip={collapsed ? t('展开') : t('收起')} onClick={toggleCollapsed}>
        {collapsed && outline && <span className="flex-1 truncate">{outline}</span>}
        {/* 收起后仍要看得到需要处理的事项。 */}
        {collapsed && backgroundTasks && <span role="img" className="flex shrink-0 items-center gap-1 text-qn-accent"
          aria-label={t('后台任务（{count}）', { count: backgroundTasks.tasks.length })}>
          <Layers size={14} aria-hidden />{backgroundTasks.tasks.length}
        </span>}
        {collapsed && hasAttention && <Badge tone="warn">{t('{count} 项待处理', { count: attentionCount })}</Badge>}
        {collapsed && failedChecks > 0 && <Badge tone="danger">{t('{count} 项失败', { count: failedChecks })}</Badge>}
        <ChevronRight size={12} className={cn('shrink-0 text-qn-muted transition-transform', !collapsed && 'rotate-90')} aria-hidden />
      </button>
    </div>
    {/* 内容不参与收起后的宽度计算，卡片宽度与高度一起过渡。 */}
    <Collapse open={!collapsed} className="w-0 min-w-full"><div className="space-y-2.5">
      {hasAttention && <DeliverySection label={t('待处理')}>
        {attention.map(({ key, question, title: source }) => {
          const label = question ? t('待回答') : t('待审批')
          const Icon = question ? MessageCircleMore : ShieldAlert
          const title = translateMessage(source) || label
          return <button key={key} type="button" className={rowClass} data-qn-tip={title} onClick={() => onAttention(key)}>
            <Icon size={14} className="shrink-0 text-qn-warn" aria-hidden />
            <span className="flex-1 truncate">{title}</span>
            <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
          </button>
        })}
        {questions.map(({ itemId, text }) => <button key={itemId} type="button" className={rowClass} data-qn-tip={text} onClick={() => onQuestion(itemId)}>
          <MessageCircleMore size={14} className="shrink-0 text-qn-warn" aria-hidden />
          <span className="flex-1 truncate">{text || t('待回答')}</span>
          <ChevronRight size={12} className="shrink-0 text-qn-muted" aria-hidden />
        </button>)}
        {turnError && <button type="button" className={`${rowClass} text-qn-danger`} onClick={() => onAttention('turn-error')}>
          <CircleAlert size={14} className="shrink-0" aria-hidden />
          <span className="flex-1 truncate">{t('本轮失败')}</span>
          <ChevronRight size={12} className="shrink-0" aria-hidden />
        </button>}
      </DeliverySection>}
      {subagents}
      {backgroundTasks && <BackgroundTasksPanel state={backgroundTasks} />}
      {files.length > 0 && <DeliverySection label={t('文件改动 · {count}', { count: files.length })} trailing={<>
        {total && <LineStats {...total} />}
        <button type="button" className="ml-auto inline-flex items-center gap-0.5 rounded-md px-1 text-qn-accent hover:bg-qn-hover"
          data-qn-tip={inRepo ? t('源代码管理') : undefined} onClick={() => void reviewAll()}>
          {t('审阅')}<ArrowUpRight size={12} aria-hidden />
        </button>
      </>}>
        <ul>{files.slice(0, 3).map(renderFile)}</ul>
        {files.length > 3 && <details className="qn-details">
          <summary className={`${rowClass} list-none text-qn-muted [&::-webkit-details-marker]:hidden`}>
            <ChevronRight size={12} className="shrink-0 transition-transform [[open]>&]:rotate-90" aria-hidden />{t('其余 {count} 个文件', { count: files.length - 3 })}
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
            <MessageFileContext.Provider value={fileContext}><CommandDetails item={command} running={status === 'running'} /></MessageFileContext.Provider>
          </PopoverContent>
        </PopoverRoot>)}
      </DeliverySection>}
      {partial && files.length + checks.length > 0 && <p className="px-1.5 text-ui-xs text-qn-muted">{t('更早的消息尚未加载，未计入')}</p>}
    </div></Collapse>
  </aside>
}
