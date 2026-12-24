import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useSettings } from '../settings/settingsStore'
import { focusAgentConversation, openAgentTerminal, openThreadInTerminal, threadOpensInTerminal } from './agentConversation'
import { agentThreadKey, useAgentTerminals } from './agentTerminals'
import { isTerminalDockExpanded, threadTerminalScope, useTerminalDock } from './dockState'

/** 在已选中的项目内切换会话。返回运行中的终端 ID，供搜索结果定位到侧栏。 */
export function openListedThread(thread: ThreadSummary, project?: { targetId: string; cwd: string }): string | undefined {
  const state = useCodex.getState()
  const { currentCwd } = state
  const targetId = project?.targetId ?? state.currentTargetId
  const { id, agent, title } = thread
  const cwd = project?.cwd ?? currentCwd ?? thread.cwd
  const link = targetId && useAgentTerminals.getState().links[targetId]?.[agentThreadKey(agent, id)]
  if (targetId && link) {
    focusAgentConversation(targetId, cwd, agent, link.termId, () => {
      const latest = useCodex.getState()
      if (latest.currentTargetId !== targetId || latest.currentCwd !== cwd) return
      // 列表可能仍保留已退出的终端关联，直接续接避免再次聚焦同一个失效标签。
      if (threadOpensInTerminal(agent, useSettings.getState().settings.agents[targetId]?.[agent])) {
        openAgentTerminal(targetId, cwd, { kind: agent, from: id }, title)
      } else void latest.openThread(id, agent)
    })
    return link.termId
  }
  if (targetId && threadOpensInTerminal(agent, useSettings.getState().settings.agents[targetId]?.[agent])) {
    openThreadInTerminal(targetId, cwd, agent, id, title)
    return
  }
  const current = targetId === state.currentTargetId && !state.openingThread && state.currentThreadId === id && state.currentAgent === agent
  // 通过终端回到原组时，底下还没有打开普通对话。此时也要先让出主区。
  const sameGroup = targetId && state.draftTerminalScope === threadTerminalScope(targetId, cwd, agent, id)
  if ((current || sameGroup) && isTerminalDockExpanded()) useTerminalDock.getState().close()
  if (current && useDock.getState().view === 'chat') return
  void state.openThread(id, agent)
}
