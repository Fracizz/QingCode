import { sessionStatusLabels, type SessionStatus } from '@qn/codex-client'

// 运行中由侧栏转圈、消息流末尾的提示和停止按钮表达，等待中由侧栏图标和消息末尾的后台任务行表达，完成与空闲是常态，顶栏都不重复。
const color: Partial<Record<SessionStatus, string>> = {
  pending: 'bg-qn-warn/10 text-qn-git-warn',
  input: 'bg-qn-warn/10 text-qn-git-warn',
  failed: 'bg-qn-danger/10 text-qn-danger',
  interrupted: 'text-qn-muted',
  unread: 'bg-qn-brand/10 text-qn-brand',
}

export function SessionStatusBadge({ status }: { status: SessionStatus | null }) {
  const tone = status && color[status]
  if (!tone) return null
  return <span role="status" className={`shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-ui-xs ${tone}`}>{sessionStatusLabels[status]}</span>
}
