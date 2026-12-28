import { useDisplayTargets } from '../devices'
import { t } from '@qn/codex-client'
import { ChevronRight, CircleAlert, MessageCircleQuestion, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import { mobileChatEnabled, agentLabel } from '../agents'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import { openWorkspaceThread, useWorkspace } from '../workspace'
import { toast } from '../toast'
import { Badge, Dialog, Empty, Note } from './ui'

/** 当前电脑上待处理的对话，新的在前。 */
function useAttentionRows() {
  const desktopId = useApp((state) => state.activeId)
  const targets = useDisplayTargets()
  const threads = useWorkspace((state) => desktopId ? state.threads[desktopId] : undefined)
  const projects = useWorkspace((state) => desktopId ? state.projects[desktopId]?.items : undefined)
  const attention = useAttention((state) => state)
  if (!desktopId) return []
  return targets.flatMap((target) => (attention[attentionScope(desktopId, target.id)] ?? []).map((entry) => {
    const thread = threads?.find((item) => item.targetId === target.id && item.agent === entry.agent && item.id === entry.threadId)
    const project = thread && projects?.find((item) => item.id === thread.projectId && item.targetId === target.id)
    return { target, entry, thread, project }
  })).sort((a, b) => b.entry.at - a.entry.at)
}

type AttentionRow = ReturnType<typeof useAttentionRows>[number]

const rowTitle = ({ thread, entry }: AttentionRow) => thread?.title || t('对话 {id}', { id: entry.threadId.slice(0, 8) })

/** 打开待处理的对话，成功返回 null，失败返回原因。 */
async function openAttention({ target, entry: { agent, threadId }, thread, project }: AttentionRow): Promise<string | null> {
  if ((!thread || !project) && !mobileChatEnabled(useApp.getState().agentSettings, target.id, agent)) {
    return t('请从项目的对话列表中打开这条对话。')
  }
  const failed = t('打开对话失败，请稍后重试')
  try {
    const ok = thread && project ? await openWorkspaceThread(thread, project)
      : await useApp.getState().openThread(threadId, agent, undefined, { targetId: target.id })
    return ok ? null : failed
  } catch {
    return failed
  }
}

/** 列表顶部的待处理卡片：等用户答复的排在前面，点一下直接进入对话；还有别的时可打开完整列表。 */
export function AttentionCard() {
  const rows = useAttentionRows()
  const [opening, setOpening] = useState(false)
  const [listOpen, setListOpen] = useState(false)
  const row = rows.find(({ entry }) => entry.approvals || entry.questions) ?? rows[0]
  if (!row) return null
  const { entry, project, target } = row
  const waiting = Boolean(entry.approvals || entry.questions)
  const status = entry.approvals ? t('待审批') : entry.questions ? t('待回答') : entry.interrupted ? t('已中断') : t('失败')
  const Icon = entry.approvals ? ShieldAlert : entry.questions ? MessageCircleQuestion : CircleAlert
  const open = async () => {
    setOpening(true)
    const error = await openAttention(row)
    setOpening(false)
    if (error) toast(error, { tone: 'error' })
  }
  return (
    <section className="qn-attention" data-tone={waiting ? 'warn' : 'danger'} aria-label={t('待处理')}>
      <button type="button" className="qn-attention-main" disabled={opening} aria-busy={opening} onClick={() => void open()}>
        <Icon size={20} strokeWidth={1.75} className="qn-attention-icon" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="qn-attention-title">{rowTitle(row)}</span>
          <span className="qn-attention-meta"><b>{status}</b> · {project?.name ?? target.name} · {agentLabel(entry.agent)}</span>
        </span>
        <span className="qn-attention-action" aria-hidden>{waiting ? t('处理') : t('查看')}</span>
      </button>
      {rows.length > 1 && <button type="button" className="qn-attention-more" aria-haspopup="dialog" aria-expanded={listOpen}
        onClick={() => setListOpen(true)}>
        {t('全部待处理（{count} 个）', { count: rows.length })}<ChevronRight size={15} aria-hidden />
      </button>}
      {listOpen && <ThreadAttentionDialog onClose={() => setListOpen(false)} />}
    </section>
  )
}

export function ThreadAttentionDialog({ onClose }: { onClose: () => void }) {
  const rows = useAttentionRows()
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <Dialog title={t('待处理')} onClose={onClose}>
      {error && <Note tone="error" message={error} />}
      {rows.length === 0 ? <Empty>{t('没有待处理的对话')}</Empty> : (
        <ul className="space-y-1.5">
          {rows.map((row) => {
            const { target, entry: { agent, threadId, questions, approvals, failed, interrupted } } = row
            const open = async () => {
              setOpening(true)
              setError(null)
              const reason = await openAttention(row)
              setOpening(false)
              if (reason) setError(reason)
              else onClose()
            }
            return (
              <li key={JSON.stringify([target.id, agent, threadId])} className="qn-row">
                <button type="button" className="qn-row-trigger flex-wrap gap-1.5" disabled={opening} onClick={() => void open()}>
                  <span className="qn-row-copy">
                    <span className="qn-list-primary wrap-anywhere">{rowTitle(row)}</span>
                    <span className="qn-subtitle block wrap-anywhere">{target.name} · {agentLabel(agent)}</span>
                  </span>
                  {!!questions && <Badge tone="warn">{t('待回答')}</Badge>}
                  {!!approvals && <Badge tone="warn">{t('待审批')}</Badge>}
                  {failed && <Badge tone="danger">{interrupted ? t('已中断') : t('失败')}</Badge>}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </Dialog>
  )
}
