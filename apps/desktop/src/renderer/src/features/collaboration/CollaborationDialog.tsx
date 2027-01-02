import { useState } from 'react'
import { t } from '@qn/codex-client'
import { COLLABORATION_AGENTS, type AgentKind, type CollaborationState, type CollaborationStatus } from '@qn/protocol'
import { Badge, ErrorNote, Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'
import { SwitchField } from '../settings/fields'
import type { Chat } from './useCollaboration'

const STATUS: Record<CollaborationStatus, { label: string; tone: 'muted' | 'ok' | 'warn' | 'danger' }> = {
  starting: { label: t('正在启动'), tone: 'muted' },
  running: { label: t('运行中'), tone: 'muted' },
  waiting: { label: t('等待你处理'), tone: 'warn' },
  completed: { label: t('已完成'), tone: 'ok' },
  failed: { label: t('失败'), tone: 'danger' },
  interrupted: { label: t('已停止'), tone: 'muted' },
  rateLimited: { label: t('已达用量限额'), tone: 'warn' },
}

/** The user's switch for letting this chat start others, and the links between them. */
export function CollaborationDialog({ chat, cwd, state, onClose }: {
  chat: Chat
  cwd: string
  state: CollaborationState
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const { targetId, agent, threadId } = chat
  const agents = COLLABORATION_AGENTS.map(agentLabel).join(t('、'))

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setProblem(null)
    try {
      // The target announces the change, which updates this dialog and every other client.
      await call('server.req', { targetId, method: 'collaboration.set', params: { agent, threadId, cwd, enabled } })
    } catch (error) {
      setProblem(friendlyError(error, t('保存设置失败')))
    } finally {
      setBusy(false)
    }
  }
  const open = (id: string, kind: AgentKind) => {
    onClose()
    void useCodex.getState().openThread(id, kind)
  }

  return (
    <Modal title={t('与其他对话协作')} onClose={onClose} width="max-w-lg">
      {state.parent ? (
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-ui">{t('此对话由另一个 {agent} 对话发起，不能再发起新对话。', { agent: agentLabel(state.parent.agent) })}</p>
          <button type="button" className="qn-button-subtle" onClick={() => open(state.parent!.threadId, state.parent!.agent)}>{t('打开原对话')}</button>
        </div>
      ) : <>
        <SwitchField label={t('允许此对话发起其他对话')} checked={state.enabled} disabled={busy} onChange={(value) => void toggle(value)} />
        <ul className="mt-2 list-disc space-y-1 pl-5 text-ui-sm leading-5 text-qn-muted">
          <li>{t('Agent 可在同一项目中新建 {agents} 对话并读取结果，适合评审和交接。新对话会消耗你的额度。', { agents })}</li>
          <li>{t('新对话修改文件或运行受限命令前会请你批准，同时最多运行 3 个。')}</li>
          <li>{t('停止此对话或关闭开关时，仍在运行的新对话也会停止。')}</li>
        </ul>
      </>}
      {problem && <div className="mt-3"><ErrorNote message={problem} /></div>}
      {state.children.length > 0 && (
        <ul className="mt-4 max-h-72 space-y-1 overflow-y-auto overscroll-contain" aria-label={t('已发起的对话')}>
          {[...state.children].reverse().map((child) => (
            <li key={child.id} className="flex items-center gap-2 rounded-lg bg-qn-panel px-3 py-2">
              <span className="shrink-0 text-ui-sm text-qn-muted">{agentLabel(child.agent)}</span>
              <span className="min-w-0 flex-1 truncate text-ui">{child.title}</span>
              <Badge tone={STATUS[child.status].tone}>{STATUS[child.status].label}</Badge>
              <button type="button" className="qn-button-subtle qn-button-sm" disabled={!child.threadId}
                onClick={() => open(child.threadId!, child.agent)}>{t('打开对话')}</button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}
