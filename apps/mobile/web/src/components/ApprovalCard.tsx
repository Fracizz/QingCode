import { approvalNote, t, translateMessage } from '@qn/codex-client'
import type { ApprovalChange, ApprovalView } from '@qn/codex-client'
import { ListTodo } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { ChatApprovalDetail, ChatRequestButton, ChatRequestCard } from '../../../../desktop/src/renderer/src/components/ChatRequestCard'
import { isHunkHeader, patchRows } from '../../../../desktop/src/renderer/src/lib/patchModel'
import { availableApprovalDecisions, type MobileApprovalDecision } from '../state'
import type { AgentKind } from '../types'
import { Markdown } from './MessageItem'
import { ChangeKind, ChangePath, diffStat, DiffStat, ToolPages } from './MessageToolDetails'
import { Badge, Button, Card } from './ui'

const ORDER: MobileApprovalDecision[] = ['accept', 'acceptForSession', 'decline', 'cancel']

const labels: Record<MobileApprovalDecision, string> = {
  accept: t('允许'),
  acceptForSession: t('本对话允许'),
  decline: t('拒绝'),
  cancel: t('拒绝并中断'),
}

// 计划审批只有两个选择，没有“本会话允许”和中断。
const PLAN_DECISIONS: MobileApprovalDecision[] = ['accept', 'decline']

const DIFF_ROWS = 200
const DIFF_TONE: Record<string, string> = { add: 'qn-diff-add', remove: 'qn-diff-remove', meta: 'text-qn-muted' }

/** 批准前要看的是开头，长改动从头显示，其余按需追加。折行显示，避免有内容藏在右侧没被看到。 */
function ApprovalDiff({ diff }: { diff: string }) {
  const all = useMemo(() => patchRows(diff), [diff])
  const [shown, setShown] = useState(DIFF_ROWS)
  // 只多出一小截时直接显示完，不必再点一次。
  const rows = all.length > shown * 1.2 ? all.slice(0, shown) : all
  const rest = all.length - rows.length
  return <>
    <div className="pb-1.5 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
      {/* 由工具参数拼出的 diff 没有真实行号，hunk 头只用来隔开不相邻的片段。 */}
      {rows.map((row, index) => isHunkHeader(row)
        ? index > 0 && <div key={row.index} className="my-1 border-t border-dashed border-qn-border" />
        : <div key={row.index} className={`px-3 ${DIFF_TONE[row.kind] ?? ''}`}>{row.text || ' '}</div>)}
    </div>
    {rest > 0 && <Button variant="ghost" className="w-full" onClick={() => setShown(rows.length + DIFF_ROWS * 5)}>
      {t('再显示 {count} 行，还有 {rest} 行', { count: Math.min(DIFF_ROWS * 5, rest), rest })}
    </Button>}
  </>
}

function ApprovalChanges({ changes }: { changes: readonly ApprovalChange[] }) {
  return (
    <div className="qn-scroll qn-surface mb-3 overflow-y-auto">
      <ToolPages items={changes} className="space-y-1" renderItem={({ path, kind, diff }, index) => {
        // 覆盖请求总带完整内容，没有任何增删行就是写入空内容。
        const emptied = kind === 'overwrite' && !diffStat(diff)
        return <section key={`${path}-${index}`} aria-label={path}>
          <div className="sticky top-0 flex min-h-9 items-center gap-2 bg-qn-card px-3 text-xs">
            <ChangeKind kind={kind} />
            <span className="qn-file-change-path"><ChangePath path={path} /></span>
            <DiffStat diff={diff} />
          </div>
          {diff && !emptied ? <ApprovalDiff diff={diff} /> : <p className="px-3 pb-2 text-xs text-qn-muted">{emptied ? t('文件将被清空') : t('没有提供改动内容')}</p>}
        </section>
      }} />
    </div>
  )
}

export function ApprovalCard({ approval, changes, agent, plan, submitting, offline, headingAction, onDecide }: {
  approval: ApprovalView
  /** 等待批准的文件改动。都没有内容时只显示文字说明。 */
  changes?: readonly ApprovalChange[]
  agent: AgentKind
  /** 有值表示这是退出计划模式的审批，内容为完整计划（取不到时为空串）。 */
  plan?: string
  submitting: boolean
  offline: boolean
  headingAction?: ReactNode
  onDecide: (decision: MobileApprovalDecision) => void
}) {
  const decisions = availableApprovalDecisions(approval, agent)
  if (plan !== undefined) {
    const choices = PLAN_DECISIONS.filter((decision) => decisions.includes(decision))
    return (
      <Card className="qn-approval">
        <div className="mb-2 flex items-center gap-2">
          <ListTodo size={16} className="shrink-0 text-qn-accent" aria-hidden />
          <span className="min-w-0 flex-1 text-sm font-medium break-words">{t('计划待批准')}</span>
          {submitting && <Badge tone="warn">{t('正在提交')}</Badge>}
          {headingAction}
        </div>
        <div className="qn-scroll mb-2 min-h-12 overflow-auto qn-surface px-3 py-2">
          {plan.trim()
            ? <div className="qn-markdown min-w-0 wrap-anywhere"><Markdown text={plan} streaming={false} /></div>
            : <pre className="qn-pre whitespace-pre-wrap text-xs">{approval.detail}</pre>}
        </div>
        {choices.length === 0 ? (
          <p className="text-sm text-qn-muted">{t('请在电脑上处理这个请求。')}</p>
        ) : (
          <>
            <p className="mb-3 text-xs text-qn-muted">{t('批准后退出计划模式并开始执行；继续规划则保持计划模式。')}</p>
            <div className="grid grid-cols-2 gap-2" aria-busy={submitting}>
              {choices.map((decision) => (
                <Button key={decision} className="px-2 text-compact" disabled={submitting || offline}
                  variant={decision === 'accept' ? 'primary' : 'default'} onClick={() => onDecide(decision)}>
                  {decision === 'accept' ? t('批准计划') : t('继续规划')}
                </Button>
              ))}
            </div>
          </>
        )}
      </Card>
    )
  }
  const note = approvalNote(approval)
  return (
    <ChatRequestCard mobile kind="approval" title={translateMessage(approval.title)} status={submitting ? t('正在提交') : undefined} busy={submitting} headingAction={headingAction}>
      {changes?.some(({ kind, diff }) => diff || kind === 'overwrite') ? <>
        {note && <p className="mb-2 text-xs whitespace-pre-wrap wrap-anywhere">{note}</p>}
        <ApprovalChanges changes={changes} />
      </> : <ChatApprovalDetail mobile>{approval.detail}</ChatApprovalDetail>}
      {decisions.length === 0 ? (
        <p className="text-sm text-qn-muted">{t('请在电脑上处理这个请求。')}</p>
      ) : (
        // 「允许」是主操作；拒绝类放后面，避免误触。
        <div className="grid grid-cols-2 gap-2" aria-busy={submitting}>
          {[...decisions].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).map((decision) => (
            <ChatRequestButton mobile key={decision} className={decisions.length % 2 === 1 && decision === 'accept' ? 'col-span-2' : undefined}
              disabled={submitting || offline}
              variant={decision === 'accept' ? 'primary' : decision === 'decline' || decision === 'cancel' ? 'danger' : 'default'}
              onClick={() => onDecide(decision)}>
              {labels[decision]}
            </ChatRequestButton>
          ))}
        </div>
      )}
    </ChatRequestCard>
  )
}
