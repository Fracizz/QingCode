import { FileText, ListTodo } from 'lucide-react'
import type { ApprovalChange, ApprovalDecision, ApprovalView } from '@qn/codex-client'
import { approvalNote, countDiffLines, t } from '@qn/codex-client'
import { parseFileHref } from '../features/files/fileLinks'
import { LineStats } from '../features/git/LineStats'
import { openFile } from '../features/workspace/openers'
import { ReplyMarkdown } from './MessageItem'
import { ToolPages } from './MessageToolDetails'
import { ChangedPath, ChangeKindBadge, PatchView } from './PatchView'
import { Badge, IconButton } from './ui'
import { ChatApprovalDetail, ChatRequestButton, ChatRequestCard } from './ChatRequestCard'
import { useMessageFileContext } from './useMessageFileContext'

/** 批准前就能看到要写入的内容。长行折行显示，避免有内容藏在右侧没被看到。 */
function ApprovalChanges({ changes }: { changes: readonly ApprovalChange[] }) {
  const context = useMessageFileContext()
  return (
    <div className="qn-scroll mb-3 max-h-[min(26rem,50vh)] overflow-y-auto rounded-lg bg-qn-code">
      <ToolPages items={changes} className="space-y-1" renderItem={({ path, kind, diff }, index) => {
        const { added, removed } = countDiffLines(diff)
        // 覆盖请求总带完整内容，没有任何增删行就是写入空内容。
        const emptied = kind === 'overwrite' && !added && !removed
        return <section key={`${path}-${index}`} aria-label={path}>
          <div className="sticky top-0 z-10 flex min-h-8 items-center gap-1.5 bg-qn-inset px-2.5 text-ui-sm">
            <span className="min-w-0 flex-1" data-qn-tip={path}><ChangedPath path={path} cwd={context?.cwd} /></span>
            <ChangeKindBadge kind={kind} />
            <LineStats added={added} removed={removed} />
            {context && kind !== 'add' && <IconButton size="sm" label={t('打开文件')}
              onClick={() => openFile({ targetId: context.targetId, path: parseFileHref(path, context.cwd)?.path ?? path })}>
              <FileText size={13} />
            </IconButton>}
          </div>
          {diff && !emptied ? <div className="font-mono text-ui-sm leading-5"><PatchView diff={diff} path={path} wrap numbered={context?.agent === 'codex'} /></div>
            : <p className="px-2.5 py-1.5 text-ui-sm text-qn-muted">{emptied ? t('文件将被清空') : t('没有提供改动内容')}</p>}
        </section>
      }} />
    </div>
  )
}

export function ApprovalCard({
  approval,
  changes,
  plan,
  submitting,
  onDecide,
}: {
  approval: ApprovalView
  /** 等待批准的文件改动。都没有内容时只显示文字说明。 */
  changes?: readonly ApprovalChange[]
  /** 有值表示这是退出计划模式的审批，内容为完整计划（取不到时为空串）。 */
  plan?: string
  submitting?: boolean
  onDecide: (decision: ApprovalDecision) => void
}) {
  if (plan !== undefined) {
    return (
      <div className="rounded-lg bg-qn-panel p-3">
        <div className="mb-2 flex items-center gap-2">
          <ListTodo size={15} className="text-qn-accent" aria-hidden />
          <span className="text-ui-md font-medium">{t('计划待批准')}</span>
          <Badge tone="warn">{submitting ? t('提交中…') : t('等待处理')}</Badge>
        </div>
        <div className="qn-scroll mb-2 max-h-[min(24rem,45vh)] overflow-auto rounded-lg bg-qn-inset px-3 py-2 text-ui">
          {plan.trim() ? (
            <div className="qn-markdown min-w-0 wrap-anywhere text-qn-prose">
              <ReplyMarkdown text={plan} streaming={false} />
            </div>
          ) : <pre className="whitespace-pre-wrap break-words font-mono text-ui-sm leading-5">{approval.detail}</pre>}
        </div>
        <p className="mb-3 text-ui-sm text-qn-muted">{t('批准后退出计划模式并开始执行；继续规划则保持计划模式。')}</p>
        <fieldset className="flex flex-wrap gap-2" disabled={submitting}>
          <button className="qn-button" onClick={() => onDecide('accept')}>
            {t('批准计划')}
          </button>
          <button className="qn-button-subtle" onClick={() => onDecide('decline')}>
            {t('继续规划')}
          </button>
        </fieldset>
      </div>
    )
  }
  const allows = (decision: ApprovalDecision) => !approval.decisions || approval.decisions.includes(decision)
  const note = approvalNote(approval)
  return (
    <ChatRequestCard kind="approval" title={approval.title} status={submitting ? t('提交中…') : t('等待处理')} busy={submitting}>
      {changes?.some(({ kind, diff }) => diff || kind === 'overwrite') ? <>
        {note && <p className="mb-2 whitespace-pre-wrap wrap-anywhere text-ui-sm text-qn-muted">{note}</p>}
        <ApprovalChanges changes={changes} />
      </> : <ChatApprovalDetail>{approval.detail}</ChatApprovalDetail>}
      <fieldset className="min-w-0 flex flex-wrap gap-2" disabled={submitting}>
        {allows('accept') && (
          <ChatRequestButton variant="primary" onClick={() => onDecide('accept')}>
            {t('允许')}
          </ChatRequestButton>
        )}
        {allows('acceptForSession') && (
          <ChatRequestButton onClick={() => onDecide('acceptForSession')}>
            {t('本对话允许')}
          </ChatRequestButton>
        )}
        <ChatRequestButton variant="danger" onClick={() => onDecide('decline')}>
          {t('拒绝')}
        </ChatRequestButton>
      </fieldset>
    </ChatRequestCard>
  )
}
