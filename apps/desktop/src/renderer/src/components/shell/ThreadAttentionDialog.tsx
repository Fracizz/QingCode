import { t } from '@qn/codex-client'
import type { ThreadAttentionEntry } from '@qn/protocol'
import { agentLabel } from '../../lib/agents'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useAttention } from '../../store/threadAttention'
import { targetDisplayName } from '../targetName'
import { Badge, EmptyState, Modal } from '../ui'

export function ThreadAttentionDialog({ onClose, onOpen }: {
  onClose: () => void
  onOpen: (targetId: string, entry: ThreadAttentionEntry) => void
}) {
  const targets = useTargets((state) => state.targets)
  const lists = useCodex((state) => state.threadLists)
  const entries = useAttention((value) => value)
  const rows = Object.entries(entries).flatMap(([targetId, records]) => records.map((entry) => ({ targetId, entry })))
    .sort((a, b) => b.entry.at - a.entry.at)
  return (
    <Modal title={t('待处理')} onClose={onClose}>
      {rows.length === 0 ? <EmptyState>{t('没有待处理的对话')}</EmptyState> : (
        <ul className="space-y-1">
          {rows.map(({ targetId, entry }) => {
            const { threadId, agent, questions, approvals, failed } = entry
            const target = targets.find(({ id }) => id === targetId)
            const thread = Object.values(lists).find(({ targetId: id, threads }) =>
              id === targetId && threads.some((item) => item.id === threadId && item.agent === agent))
              ?.threads.find((item) => item.id === threadId && item.agent === agent)
            return (
              <li key={JSON.stringify([targetId, agent, threadId])}>
                <button type="button" className="qn-button-subtle flex w-full flex-wrap items-center gap-2 text-left"
                  onClick={() => onOpen(targetId, entry)}>
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium">{thread?.title || t('对话 {id}', { id: threadId.slice(0, 8) })}</span>
                    <span className="block text-ui-sm text-qn-muted">{target ? targetDisplayName(target) : targetId} · {agentLabel(agent)}</span>
                  </span>
                  {!!questions && <Badge tone="warn">{t('待回答')}</Badge>}
                  {!!approvals && <Badge tone="warn">{t('待审批')}</Badge>}
                  {failed && <Badge tone="danger">{t('失败')}</Badge>}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </Modal>
  )
}
