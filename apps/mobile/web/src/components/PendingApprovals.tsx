import { approvalChanges, planApproval, t, type ApprovalView, type ThreadView } from '@qn/codex-client'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useApp } from '../store'
import type { AgentKind } from '../types'
import { ApprovalCard } from './ApprovalCard'
import { Button } from './ui'

/** 待处理的请求固定在输入框上方，翻看消息时也不会滚走。最高占对话区六成，长内容在卡片里滚动。 */
export function ApprovalDock({ collapsed, children }: { collapsed?: boolean; children: ReactNode }) {
  return <section className="qn-approval-dock" aria-label={t('待审批')} data-collapsed={collapsed || undefined}>{children}</section>
}

/** 按到达顺序一次显示一条。提问类请求有自己的面板，不在这里显示。 */
export function PendingApprovals({ view, agent, offline }: { view: ThreadView | undefined; agent: AgentKind; offline: boolean }) {
  const respondApproval = useApp((s) => s.respondApproval)
  const submitting = useApp((s) => s.approvalSubmitting)
  const [selected, setSelected] = useState<ApprovalView['requestId']>()
  // 收起状态只对当前这一条有效，换成下一条时重新展开。
  const [collapsedId, setCollapsedId] = useState<ApprovalView['requestId']>()
  const approvals = (view?.pendingApprovals ?? []).filter((approval) => !approval.questions?.length)
  const index = Math.max(0, approvals.findIndex((approval) => approval.requestId === selected))
  const approval = approvals[index]
  if (!approval) return null
  const collapsed = collapsedId === approval.requestId
  const move = (delta: number) => setSelected(approvals[(index + delta + approvals.length) % approvals.length]!.requestId)
  return <ApprovalDock collapsed={collapsed}>
    <ApprovalCard key={String(approval.requestId)} approval={approval} changes={approvalChanges(view, approval)} agent={agent} plan={planApproval(view, approval)?.plan}
      submitting={Boolean(submitting[String(approval.requestId)])} offline={offline}
      onDecide={(decision) => void respondApproval(approval.requestId, decision)}
      headingAction={<div className="qn-approval-nav">
        {approvals.length > 1 && <>
          <Button variant="ghost" aria-label={t('上一项审批')} onClick={() => move(-1)}><ChevronLeft size={16} aria-hidden /></Button>
          <span className="text-xs tabular-nums" aria-live="polite">{index + 1}/{approvals.length}</span>
          <Button variant="ghost" aria-label={t('下一项审批')} onClick={() => move(1)}><ChevronRight size={16} aria-hidden /></Button>
        </>}
        <Button variant="ghost" aria-label={collapsed ? t('展开审批') : t('收起审批')} aria-expanded={!collapsed}
          onClick={() => setCollapsedId(collapsed ? undefined : approval.requestId)}>
          {collapsed ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
        </Button>
      </div>} />
  </ApprovalDock>
}
