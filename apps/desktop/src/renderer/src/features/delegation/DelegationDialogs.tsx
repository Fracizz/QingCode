// 派发对话框与审阅对话框的全局挂载点：入口分散在输入框、侧栏菜单和托盘，统一经 store 打开。
import { Split } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { IconButton } from '../../components/ui'
import { useDelegation } from './delegationStore'
import { DispatchDialog } from './DispatchDialog'
import { ReviewDialog } from './ReviewDialog'

export function DelegationDialogs() {
  const dispatch = useDelegation((state) => state.dispatch)
  const reviewId = useDelegation((state) => state.reviewId)
  const closeDispatch = useDelegation((state) => state.closeDispatch)
  const closeReview = useDelegation((state) => state.closeReview)
  return (
    <>
      {dispatch && <DispatchDialog key={`${dispatch.targetId}\u0000${dispatch.cwd}\u0000${dispatch.threadId ?? ''}\u0000${dispatch.terminalId ?? ''}`} request={dispatch} onClose={closeDispatch} />}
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
