import { sessionStatusLabels, type SessionStatus } from '@qn/codex-client'

// 顶栏只标出需要用户处理的状态。运行中已有侧栏转圈和消息流末尾的提示，完成与空闲是常态，都不重复。
const color: Partial<Record<SessionStatus, string>> = {
  pending: 'bg-qn-warn/10 text-qn-git-warn',
  input: 'bg-qn-warn/10 text-qn-git-warn',
  failed: 'bg-qn-danger/10 text-qn-danger',
}

export function SessionStatusBadge({ status }: { status: SessionStatus | null }) {
  const tone = status && color[status]
  if (!tone) return null
  return <span role="status" className={`shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-ui-xs ${tone}`}>{sessionStatusLabels[status]}</span>
}
