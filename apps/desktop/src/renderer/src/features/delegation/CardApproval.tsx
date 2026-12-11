// 终端执行方（Claude）的待审批项：没有对话页可处理，在托盘卡片和看板卡片上直接批准或拒绝（参照 Orca 的审批卡片）。
import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { approvalKindLabel, cardApproval } from './delegationModel'
import { useDelegation } from './delegationStore'

export function CardApproval({ task, className }: { task: DelegatedTask; className?: string }) {
  const approval = cardApproval(task)
  const decide = useDelegation((state) => state.decide)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!approval) return null
  const answer = async (decision: 'accept' | 'decline') => {
    setBusy(true)
    setError(null)
    try {
      await decide(task, decision)
    } catch (reason) {
      setError(friendlyError(reason, t('审批失败')))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div role="group" aria-label={approvalKindLabel(approval.kind)} className={cn('rounded-md border border-qn-warn/50 px-2 py-1.5', className)}>
      <p className="text-ui-xs font-medium text-qn-warn">{approvalKindLabel(approval.kind)}</p>
      <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-all font-mono text-ui-xs text-qn-text">{approval.summary}</p>
      <div className="mt-1.5 flex justify-end gap-1">
        <button type="button" className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs" disabled={busy}
          onClick={() => void answer('decline')}>
          <X size={12} aria-hidden />{t('拒绝')}
        </button>
        <button type="button" className="qn-button inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs" disabled={busy}
          onClick={() => void answer('accept')}>
          <Check size={12} aria-hidden />{t('批准')}
        </button>
      </div>
      {error && <p role="alert" className="mt-1 text-ui-xs text-qn-danger">{error}</p>}
    </div>
  )
}
