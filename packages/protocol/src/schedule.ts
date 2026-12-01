import type { AgentKind } from './messages'

export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly'

export type ScheduleCadence = {
  frequency: ScheduleFrequency
  time: string
  timeZone: string
  weekday?: number
}

export type ScheduleRunStatus =
  | 'running' | 'waiting' | 'succeeded' | 'failed' | 'interrupted' | 'skipped' | 'missed' | 'rateLimited'

export type ScheduleRunReason =
  | 'agentUnavailable' | 'profileChanged' | 'projectUnavailable' | 'startFailed' | 'permissionsUnavailable'
  | 'timeout' | 'agentExited' | 'daemonRestarted' | 'turnFailed' | 'busy' | 'threadBusy' | 'threadUnavailable'

export type ScheduleRun = {
  id: string
  agent: AgentKind
  scheduledAt: number | null
  startedAt: number | null
  finishedAt: number | null
  status: ScheduleRunStatus
  threadId?: string
  reason?: ScheduleRunReason
}

export type ScheduleInput = {
  id?: string
  cwd: string
  name: string
  agent: AgentKind
  /** 已有会话 ID。null 切回每次新建，省略时保留已保存的选择。 */
  threadId?: string | null
  prompt: string
  cadence: ScheduleCadence
  enabled: boolean
  piAcknowledged?: boolean
}

export type ScheduleSummary = Omit<ScheduleInput, 'id' | 'piAcknowledged' | 'threadId'> & {
  id: string
  threadId?: string
  nextRunAt: number | null
  rateLimitedUntil: number | null
  requiresManualResume: boolean
  activeRun?: ScheduleRun
  lastRun?: ScheduleRun
}

export type ScheduleRuntime = {
  codexPath?: string
  codexHome?: string
  claudePath?: string
  claudeConfigDir?: string
  piPath?: string
}

export interface ScheduleMethods {
  /** listAll 由支持跨项目列出任务的目标返回，旧目标缺省。 */
  'schedule.capabilities': { params: Record<string, never>; result: { continueThread: true; listAll?: true } }
  /** 省略 cwd 时返回目标上的全部任务，包括项目已移除后遗留的任务。 */
  'schedule.list': { params: { cwd?: string }; result: ScheduleSummary[] }
  'schedule.preview': { params: { cadence: ScheduleCadence }; result: number[] }
  'schedule.upsert': { params: ScheduleInput & { runtime?: ScheduleRuntime }; result: ScheduleSummary }
  'schedule.setEnabled': { params: { id: string; cwd: string; enabled: boolean }; result: ScheduleSummary }
  'schedule.runNow': { params: { id: string; cwd: string }; result: { runId: string } }
  'schedule.runs': { params: { id: string; cwd: string }; result: ScheduleRun[] }
  'schedule.delete': { params: { id: string; cwd: string }; result: Record<string, never> }
  'schedule.pauseProject': { params: { cwd: string }; result: { paused: number } }
}

export type ScheduleChangedEvent = { cwd: string }
