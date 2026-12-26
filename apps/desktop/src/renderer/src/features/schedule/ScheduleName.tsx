import type { AgentKind, ScheduleSummary } from '@qn/protocol'
import { threadKey } from '../../lib/threads'
import { threadListFor, useCodex } from '../../store/codex'
import { useThreadPrefs } from '../../store/threadPrefs'

// 只从本机已加载的列表和别名读取标题，避免把用户的本地重命名写回目标机。
export function useScheduleThreadTitle(targetId: string, cwd: string, agent: AgentKind, threadId?: string) {
  const local = useThreadPrefs((state) => threadId ? state.byTarget[targetId]?.names[threadKey(agent, threadId)] : undefined)
  const listed = useCodex((state) => {
    if (!threadId || local) return undefined
    const title = (path: string | null) => threadListFor(state, targetId, path)?.threads
      .find((item) => item.agent === agent && item.id === threadId)?.title
    return title(cwd) || title(null)
  })
  return local || listed
}

export function ScheduleName({ targetId, task }: { targetId: string; task: ScheduleSummary }) {
  const id = task.chatSend ? task.threadId : undefined
  const title = useScheduleThreadTitle(targetId, task.cwd, task.agent, id)
  if (!id) return task.name
  return <>{task.name} · {title && <>{title} </>}<span className="text-ui-xs text-qn-muted">#{id.slice(-4)}</span></>
}
