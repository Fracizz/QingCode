// 会话页顶部的派发执行方卡片：终端执行方（Claude）没有对话页，在这里看进度、批准或拒绝待审批项、打开执行方终端。
import { t } from '@qn/codex-client'
import { Check, SquareTerminal, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import { focusTerminal } from '../terminalLaunch'
import type { Connection, Project } from '../types'
import {
  cardApproval, decideDelegation, loadDelegations, mobileDelegationCards, taskTitle, useDelegations, workerProject,
  type MobileDelegationTask,
} from '../delegations'
import { AgentTag, Badge, Button } from './ui'

const emptyTasks: MobileDelegationTask[] = []

const approvalLabel = (kind: NonNullable<MobileDelegationTask['pendingApproval']>['kind']) =>
  kind === 'command' ? t('待批准命令') : kind === 'patch' ? t('待批准改文件') : t('待批准权限')

export function DelegationCards({ projects }: { projects: readonly Project[] }) {
  const connection = useApp((s) => gatewayAvailable(s) ? s.connections.find((item) => item.id === s.activeId) : undefined)
  const tasks = useDelegations((s) => connection ? s.tasks[connection.id] : undefined) ?? emptyTasks
  useEffect(() => {
    if (connection) void loadDelegations(connection)
  }, [connection])
  const cards = useMemo(() => mobileDelegationCards(tasks), [tasks])
  if (!connection || !cards.length) return null
  return (
    <section className="qn-workspace-group" aria-label={t('派发的执行方')}>
      <div className="qn-list-label"><span>{t('派发的执行方')}</span></div>
      <div className="qn-list-group">
        {cards.map((task) => <DelegationCard key={task.id} task={task} connection={connection} project={workerProject(task, projects)} />)}
      </div>
    </section>
  )
}

function DelegationCard({ task, connection, project }: { task: MobileDelegationTask; connection: Connection; project: Project | null }) {
  const approval = cardApproval(task)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const waiting = task.status === 'waiting'
  const answer = async (decision: 'accept' | 'decline') => {
    setBusy(true)
    setError(null)
    try {
      await decideDelegation(connection, task, decision)
    } catch (reason) {
      setError(friendlyError(reason, t('审批失败')))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="qn-row qn-list-row block w-full">
      <div className="flex min-w-0 items-center gap-2">
        <AgentTag agent={task.agent} />
        <span className="qn-list-primary min-w-0 flex-1 truncate">{taskTitle(task)}</span>
        <Badge tone={waiting ? 'warn' : 'accent'}>{waiting ? t('等你处理') : t('运行中')}</Badge>
      </div>
      {task.activity && !approval && <p className="qn-subtitle mt-1 line-clamp-2">{task.activity}</p>}
      {approval && (
        <div className="mt-2" role="group" aria-label={approvalLabel(approval.kind)}>
          <p className="text-sm text-qn-warn">{approvalLabel(approval.kind)}</p>
          <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-all font-mono text-xs text-qn-text">{approval.summary}</p>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {task.termId && project && (
          <Button variant="ghost" onClick={() => focusTerminal(connection.id, project, task.termId!)}>
            <SquareTerminal size={16} aria-hidden />{t('打开终端')}
          </Button>
        )}
        {task.termId && !project && <span className="qn-subtitle mr-auto">{t('执行方终端在独立工作区，请在电脑上打开')}</span>}
        {approval && <>
          <Button disabled={busy} onClick={() => void answer('decline')}><X size={16} aria-hidden />{t('拒绝')}</Button>
          <Button variant="primary" disabled={busy} onClick={() => void answer('accept')}><Check size={16} aria-hidden />{t('批准')}</Button>
        </>}
      </div>
      {error && <p role="alert" className="mt-1 text-sm text-qn-danger">{error}</p>}
    </div>
  )
}
