import { useEffect, useState } from 'react'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { serverCall } from '../features/workspace/serverCall'

const empty = new Set<string>()

/** 只在可见的空闲对话中查询已绑定快照，旧目标和非 Git 项目都不提供入口。 */
export function useFileCheckpoints(targetId: string | null | undefined, agent: AgentKind, threadId: string | null | undefined,
  cwd: string | null | undefined, enabled: boolean, version: number) {
  const key = enabled && targetId && threadId && cwd && AGENT_CAPABILITIES[agent].worktreeCheckpoints
    ? JSON.stringify([targetId, agent, threadId, cwd]) : ''
  const [list, setList] = useState<{ key: string; ids: Set<string> }>()
  useEffect(() => {
    if (!key || !targetId || !cwd || !threadId) return
    let current = true
    void serverCall(targetId, 'git.checkpoint.list', { agent, threadId, cwd }).then((data) => {
      if (current) setList({ key, ids: new Set(data.turnIds) })
    }).catch(() => { if (current) setList(undefined) })
    return () => { current = false }
  }, [key, targetId, agent, threadId, cwd, version])
  return list?.key === key ? list.ids : empty
}
