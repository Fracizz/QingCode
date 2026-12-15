import { sessionStatusLabels, type SessionStatus } from '@qn/codex-client'

const color: Record<SessionStatus, string> = {
  idle: 'text-qn-dim',
  running: 'bg-qn-brand/10 text-qn-brand',
  pending: 'bg-qn-warn/10 text-qn-git-warn',
  input: 'bg-qn-warn/10 text-qn-git-warn',
  completed: 'text-qn-muted',
  failed: 'bg-qn-danger/10 text-qn-danger',
  interrupted: 'text-qn-muted',
  unread: 'bg-qn-brand/10 text-qn-brand',
}

export function SessionStatusBadge({ status }: { status: SessionStatus }) {
  return <span className={`shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-ui-xs ${color[status]}`}>{sessionStatusLabels[status]}</span>
}
