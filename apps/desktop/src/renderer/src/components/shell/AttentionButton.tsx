import { useEffect, useMemo, useState } from 'react'
import { CircleAlert, CirclePause, Inbox, MessageSquare, ShieldAlert } from 'lucide-react'
import { sessionStatusLabels, t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { mainThread, openNotification } from '../../features/agentctl/openNotification'
import { agentLabel } from '../../lib/agents'
import type { ThreadSummary } from '../../lib/threads'
import { formatRelative } from '../../lib/time'
import { useCodex } from '../../store/codex'
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useAttention } from '../../store/threadAttention'
import { AgentIcon } from '../AgentIcon'
import { Collapse } from '../Collapse'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../primitives'
import { targetDisplayName } from '../targetName'
import { attentionRows, type AttentionRow } from './attentionRows'
import { SidebarNavItem } from './SidebarNavItem'

/** 与侧栏对话行的状态图标一致。 */
const statusIcons = {
  pending: <ShieldAlert size={15} className="text-qn-warn" aria-hidden />,
  input: <MessageSquare size={15} className="text-qn-warn" aria-hidden />,
  failed: <CircleAlert size={15} className="text-qn-danger" aria-hidden />,
  interrupted: <CirclePause size={15} className="text-qn-muted" aria-hidden />,
} satisfies Record<AttentionRow['status'], unknown>

function useAttentionRows(): AttentionRow[] {
  const snapshot = useAttention((value) => value)
  const targets = useTargets((s) => s.targets)
  const threadLists = useCodex((s) => s.threadLists)
  const byTarget = useProjects((s) => s.byTarget)
  return useMemo(() => attentionRows({
    snapshot, targets, threadLists,
    projects: (targetId) => projectListOf({ byTarget }, targetId).projects,
    mainThread: (chat) => mainThread(useCodex.getState(), chat),
  }), [snapshot, targets, threadLists, byTarget])
}

/** 侧栏顶部的「待处理」：汇总所有已连接目标上等待审批、回答或运行失败的对话。没有时不占位置。 */
export function AttentionButton({ onOpen }: { onOpen: (project: Project, thread: ThreadSummary) => void }) {
  const rows = useAttentionRows()
  const [open, setOpen] = useState(false)
  const count = rows.length
  const waiting = rows.some(({ status }) => status === 'pending' || status === 'input')
  const missing = [...new Set(rows.flatMap(({ thread, target }) => thread ? [] : [target.id]))].join('\n')

  // 没展开过的项目还没有对话列表，打开时读一次以显示标题。
  useEffect(() => {
    if (!open || !missing) return
    for (const targetId of missing.split('\n')) void useCodex.getState().refreshThreads({ targetId, cwd: null }, { quiet: true })
  }, [open, missing])
  useEffect(() => { if (!count) setOpen(false) }, [count])

  const openRow = ({ target, agent, threadId, thread, project }: AttentionRow) => {
    if (thread && project) onOpen(project, thread)
    // 项目已从列表移除时按会话目录打开。
    else if (thread) openNotification(JSON.stringify({ targetId: target.id, agent, threadId }))
    else useTargets.setState({ notice: t('没有读到这条对话，请从项目的对话列表中打开') })
  }
  return (
    <Collapse open={count > 0}>
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger asChild>
          <SidebarNavItem icon={Inbox} label={t('待处理')}
            badge={{ count, label: t('{count} 个对话需要处理', { count }), tone: waiting ? 'warn' : 'danger' }} />
        </MenuTrigger>
        <MenuContent side="right" aria-label={t('待处理')}
          className="qn-scroll max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto">
          {rows.map((row) => (
            <MenuItem key={row.key} icon={statusIcons[row.status]} className="min-h-11" onSelect={() => openRow(row)}
              hint={<span className="flex items-center gap-1.5 text-ui-xs tabular-nums">
                {formatRelative(row.at)}
                <span role="img" aria-label={agentLabel(row.agent)}><AgentIcon agent={row.agent} size={12} /></span>
              </span>}>
              <span className="block truncate">{row.thread?.title || t('对话 {id}', { id: row.threadId.slice(0, 8) })}</span>
              <span className="block truncate text-ui-sm text-qn-muted">
                {[sessionStatusLabels[row.status], row.project?.name, targetDisplayName(row.target)].filter(Boolean).join(' · ')}
              </span>
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </Collapse>
  )
}
