// 派发、任务详情和审阅对话框的全局挂载点。
import { Split } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { IconButton } from '../../components/ui'
import { useDelegation } from './delegationStore'
import { DispatchDialog } from './DispatchDialog'
import { ReviewDialog } from './ReviewDialog'
import { TaskDetailDialog } from './TaskDetailDialog'

export function DelegationDialogs() {
  const dispatch = useDelegation((state) => state.dispatch)
  const detail = useDelegation((state) => state.detailId ? state.tasks[state.detailId] : undefined)
  const reviewId = useDelegation((state) => state.reviewId)
  const closeDispatch = useDelegation((state) => state.closeDispatch)
  const closeTaskDetail = useDelegation((state) => state.closeTaskDetail)
  const closeReview = useDelegation((state) => state.closeReview)
  return (
    <>
      {dispatch && <DispatchDialog key={`${dispatch.targetId}\u0000${dispatch.cwd}\u0000${dispatch.threadId ?? ''}\u0000${dispatch.terminalId ?? ''}`} request={dispatch} onClose={closeDispatch} />}
      {detail && <TaskDetailDialog key={detail.id} task={detail} onClose={closeTaskDetail} />}
      {reviewId && <ReviewDialog key={reviewId} id={reviewId} onClose={closeReview} />}
    </>
  )
}

/** 输入框旁的「派发」按钮：把当前草稿带进派发对话框。 */
export function DispatchButton({ targetId, cwd, threadId, agent, terminalId, draft = '', disabled }: {
  targetId: string
  cwd: string
  threadId?: string | null
  agent?: AgentKind
  terminalId?: string
  draft?: string
  disabled?: boolean
}) {
  const openDispatch = useDelegation((state) => state.openDispatch)
  return (
    <IconButton size="sm" label={t('派发给其他 Agent')} disabled={disabled}
      onClick={() => openDispatch({ targetId, cwd, ...(threadId ? { threadId, ...(agent ? { agent } : {}) } : {}), ...(terminalId ? { terminalId } : {}), ...(draft.trim() ? { prompt: draft } : {}) })}>
      <Split size={14} />
    </IconButton>
  )
}
