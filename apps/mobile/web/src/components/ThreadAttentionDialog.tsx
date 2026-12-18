import { t } from '@qn/codex-client'
import { useState } from 'react'
import { mobileChatEnabled, agentLabel } from '../agents'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import { openWorkspaceThread, useWorkspace } from '../workspace'
import { Badge, Dialog, Empty, Note } from './ui'

export function ThreadAttentionDialog({ onClose }: { onClose: () => void }) {
  const desktopId = useApp((state) => state.activeId)
  const targets = useApp((state) => state.targets)
  const threads = useWorkspace((state) => desktopId ? state.threads[desktopId] : undefined)
  const projects = useWorkspace((state) => desktopId ? state.projects[desktopId]?.items : undefined)
  const attention = useAttention((state) => state)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rows = desktopId ? targets.flatMap((target) => (attention[attentionScope(desktopId, target.id)] ?? [])
    .map((entry) => ({ target, entry }))).sort((a, b) => b.entry.at - a.entry.at) : []

  return (
    <Dialog title={t('待处理')} onClose={onClose}>
      {error && <Note tone="error" message={error} />}
      {rows.length === 0 ? <Empty>{t('没有待处理的对话')}</Empty> : (
        <ul className="space-y-1.5">
          {rows.map(({ target, entry }) => {
            const { agent, threadId, questions, approvals, failed } = entry
            const thread = threads?.find((item) => item.targetId === target.id && item.agent === agent && item.id === threadId)
            const project = thread && projects?.find((item) => item.id === thread.projectId && item.targetId === target.id)
            const open = async () => {
              if ((!thread || !project) && !mobileChatEnabled(useApp.getState().agentSettings, target.id, agent)) {
                setError(t('请从项目的对话列表中打开这条对话。'))
                return
              }
              const failedToOpen = t('打开对话失败，请稍后重试')
              setOpening(true)
              setError(null)
              try {
                const ok = thread && project ? await openWorkspaceThread(thread, project)
                  : await useApp.getState().openThread(threadId, agent, undefined, { targetId: target.id })
                if (ok) onClose()
                else setError(failedToOpen)
              } catch {
                setError(failedToOpen)
              } finally {
                setOpening(false)
              }
            }
            return (
              <li key={JSON.stringify([target.id, agent, threadId])} className="qn-row">
                <button type="button" className="qn-row-trigger flex-wrap gap-1.5" disabled={opening} onClick={() => void open()}>
                  <span className="qn-row-copy">
                    <span className="qn-list-primary wrap-anywhere">{thread?.title || t('对话 {id}', { id: threadId.slice(0, 8) })}</span>
                    <span className="qn-subtitle block wrap-anywhere">{target.name} · {agentLabel(agent)}</span>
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
    </Dialog>
  )
}
