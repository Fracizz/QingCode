// 手机终端的名称与电脑终端标签保持一致：Agent 终端显示关联会话的标题，普通终端显示「Shell 名 序号」。
import { t, terminalForkTitle, terminalSessionId } from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { useMemo } from 'react'
import type { ThreadSummary } from './state'
import { useApp } from './store'
import type { Project } from './types'
import { useWorkspace } from './workspace'
import { preferenceKey } from './workspaceModel'

type TitledThread = Pick<ThreadSummary, 'id' | 'agent' | 'title'>

/**
 * 按启动时间排好的终端列表算出各终端的名称，规则同电脑 TerminalDock 的 tabLabel：
 * Agent 终端取会话标题；会话尚未进入列表时，续接沿用原标题、分支加「（分支）」，新建叫「新对话」。
 * Codex 新建、分支的会话 id 由电脑认领并告知 daemon；关联前先显示启动名称。
 */
export function terminalTitles(terminals: readonly TermInfo[], threads: readonly TitledThread[]): Record<string, string> {
  const titleOf = (agent: string, id: string | undefined) => id
    ? threads.find((thread) => thread.agent === agent && thread.id === id)?.title.trim() || undefined : undefined
  return Object.fromEntries(terminals.map((info, index) => {
    const agent = info.agent
    if (!agent) {
      const shell = info.shell.split(/[\\/]/).at(-1)
      return [info.termId, shell ? `${shell} ${index + 1}` : t('终端 {index}', { index: index + 1 })]
    }
    const own = titleOf(agent.kind, terminalSessionId(info))
    if (own) return [info.termId, own]
    if (agent.forkName) return [info.termId, agent.forkName]
    const source = titleOf(agent.kind, agent.from)
    if (source) return [info.termId, (agent.fork ? terminalForkTitle(source) : source) ?? t('新对话')]
    return [info.termId, t('新对话')]
  }))
}

/** 项目下手机已知的会话标题：会话页缓存与当前项目列表合并，手机本地重命名优先。 */
export function useProjectThreadTitles(project: Pick<Project, 'id' | 'targetId'>): TitledThread[] {
  const desktopId = useApp((s) => s.activeId)
  const selected = useApp((s) => s.selectedTargetId === project.targetId && s.selectedProjectId === project.id)
  const listed = useApp((s) => s.threads)
  const cached = useWorkspace((s) => desktopId ? s.threads[desktopId] : undefined)
  const preferences = useWorkspace((s) => desktopId ? s.preferences[desktopId] : undefined)
  return useMemo(() => {
    const local = (thread: TitledThread) => preferences?.threads[preferenceKey({ targetId: project.targetId, agent: thread.agent, id: thread.id })]?.title
    const own = (cached ?? []).filter((thread) => thread.targetId === project.targetId && thread.projectId === project.id)
    return [...(selected ? listed : []), ...own].map((thread) => {
      const title = local(thread)
      return title ? { ...thread, title } : thread
    })
  }, [project.targetId, project.id, selected, listed, cached, preferences])
}
