import { getLocale, t } from '@qn/codex-client'
import { scheduleDayMinutes } from '@qn/protocol'
import type {
  AgentKind, ScheduleAccessMode, ScheduleCadence, ScheduleKind, ScheduleMethods, ScheduleQuotaWindow, ScheduleRun,
  ScheduleRunReason, ScheduleRunStatus, ScheduleSummary, ScheduleWarmupResult,
} from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { BackendCallError, call } from '../../lib/backend'
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { systemTimeZone } from './timeZones'

export { AGENT_LABELS as AGENTS } from '@qn/codex-client'

export const statuses: Record<ScheduleRunStatus, string> = {
  running: t('运行中'), waiting: t('等待你处理'), succeeded: t('运行成功'), failed: t('运行失败'),
  interrupted: t('已中断'), skipped: t('已跳过'), missed: t('错过触发时间'), rateLimited: t('Agent 额度已耗尽'),
}

export const reasons: Record<ScheduleRunReason, string> = {
  agentUnavailable: t('Agent 无法启动'), profileChanged: t('Agent 配置已变化，请重新保存任务'),
  projectUnavailable: t('项目目录不可用，任务已暂停'), startFailed: t('无法启动定时对话'),
  permissionsUnavailable: t('Codex 未确认只读权限，提示词未发送'),
  timeout: t('运行超时'), agentExited: t('Agent 已退出'), daemonRestarted: t('目标服务已重启'),
  turnFailed: t('对话运行出错'), busy: t('目标上有另一项定时任务在运行'),
  threadBusy: t('所选对话正在运行'), threadUnavailable: t('所选对话不可用'),
  resetCreditRedeemed: t('已自动使用一张重置卡，额度已重置'),
  resetCreditUnavailable: t('没有可用的重置卡'),
  resetCreditNotNeeded: t('重置卡即将过期，但当前没有需要重置的额度'),
  resetCreditUnconfirmed: t('重置卡过期前未能确认使用结果，请在额度详情核对'),
  resetCreditMissed: t('重置卡过期前目标服务未运行，未能处理'),
  quotaUnavailable: t('暂时读不到额度窗口'),
}

export const kindLabels: Record<ScheduleKind, string> = {
  prompt: t('发送提示词'), warmup: t('额度预热'), resetCredit: t('使用重置卡'),
}

export function kindHint(agent: AgentKind, kind: ScheduleKind): string {
  if (kind === 'prompt') return t('按设定的提示词运行任务。')
  if (kind === 'resetCredit') {
    return t('每张 Codex 重置卡过期前 1 分钟，目标机会自动用掉它来重置额度；当时没有需要重置的额度则不使用。仅在任务启用且目标机运行时生效。')
  }
  return agent === 'claude'
    ? t('到点新建临时对话，只发一句最短的提示词，让 Claude 的五小时窗口从这时开始计时，不读写项目文件。')
    : t('到点新建临时对话，只发一句最短的提示词，让 Codex 的五小时窗口从这时开始计时，不读写项目文件。')
}

/** 按间隔预热时当天的各次运行时刻，如 09:00 · 14:00 · 19:00。 */
export function dayTimesText(cadence: ScheduleCadence, separator = ' · '): string {
  return scheduleDayMinutes(cadence).map((at) =>
    `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`).join(separator)
}

const localeTag = () => getLocale() === 'en' ? 'en-US' : 'zh-CN'

/** day 从周日起算，与 ScheduleCadence.weekday 一致。 */
export function weekdayName(day: number, style: 'long' | 'short'): string {
  return new Intl.DateTimeFormat(localeTag(), { weekday: style, timeZone: 'UTC' }).format(Date.UTC(2026, 0, 4 + day))
}

/** 任务行里的运行周期，如「工作日 09:00」；时区与本机不同时一并标出。 */
export function cadenceText(cadence: ScheduleCadence): string {
  if (cadence.frequency === 'once') return `${cadence.date ?? ''} ${cadence.time} ${cadence.timeZone}`.trim()
  const day = cadence.frequency === 'daily' ? t('每天') : cadence.frequency === 'weekdays' ? t('工作日')
    : t('每{weekday}', { weekday: weekdayName(cadence.weekday ?? 1, 'short') })
  const zone = cadence.timeZone === systemTimeZone() ? '' : ` ${cadence.timeZone}`
  return `${day} ${dayTimesText(cadence, ' / ')}${zone}`
}

/** 预热读到的窗口：按窗口时长命名，给出剩余额度与重置时间。 */
export function warmupWindowText(window: ScheduleQuotaWindow | null, fallback: '5h' | 'week'): string | null {
  if (!window) return null
  const name = window.windowDurationMins === 10_080 || (window.windowDurationMins === null && fallback === 'week')
    ? t('每周') : window.windowDurationMins !== null && window.windowDurationMins !== 300
      ? t('{minutes} 分钟窗口', { minutes: window.windowDurationMins }) : t('5 小时')
  const remaining = window.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, 100 - window.usedPercent)))
  const reset = window.resetsAt === null ? null : describeTime(window.resetsAt * 1000)
  if (remaining === null) return reset && t('{name} 窗口将于 {time} 重置', { name, time: reset })
  if (!reset) return t('{name} 剩余 {percent}%', { name, percent: remaining })
  return t('{name} 剩余 {percent}%，将于 {time} 重置', { name, percent: remaining, time: reset })
}

export function warmupText(warmup: ScheduleWarmupResult | undefined): string {
  const parts = [warmupWindowText(warmup?.primary ?? null, '5h'), warmupWindowText(warmup?.secondary ?? null, 'week')]
  return parts.filter((part): part is string => !!part).join(' · ')
}

export type ScheduleProject = Project & { targetName: string }

// 档位名与对话的访问模式一致；定时运行无人值守，说明按定时场景单独写。
export const accessLabels: Record<ScheduleAccessMode, string> = {
  plan: t('计划模式'), default: t('请求批准'), auto: t('替我批准'), fullAccess: t('完全访问'),
}

export function accessHint(agent: AgentKind, mode: ScheduleAccessMode): string {
  if (mode === 'plan') return t('只分析并给出计划，不改动文件。')
  if (mode === 'fullAccess') {
    return t('关闭沙箱与审批，任务会在无人值守时直接改文件、运行命令并访问网络。')
  }
  if (mode === 'auto') {
    return agent === 'codex'
      ? t('工作区内可写，由 Codex 自动审查并决定是否批准。')
      : t('由 Claude 分类器自动审批，无法判断时记为等待你处理。')
  }
  return agent === 'codex'
    ? t('只读沙箱，需要批准时本次运行记为等待你处理。')
    : t('按 Agent 自身配置，需要批准时本次运行记为等待你处理。')
}

export function scheduleCall<M extends keyof ScheduleMethods>(
  targetId: string, method: M, params: ScheduleMethods[M]['params'],
): Promise<ScheduleMethods[M]['result']> {
  return call('server.req', { targetId, method, params }) as Promise<ScheduleMethods[M]['result']>
}

export function scheduleError(error: unknown): string {
  if (error instanceof BackendCallError && error.code === 'method') return t('目标服务版本过旧，请升级后使用定时任务。')
  return error instanceof Error ? t(error.message) : t('定时任务请求失败')
}

export function formatTime(at: number, timeZone?: string): string {
  return new Intl.DateTimeFormat(localeTag(), { dateStyle: 'short', timeStyle: 'short', timeZone }).format(at)
}

/** timeZone 中的日历日，以 UTC 零点表示，只用来算相差几天。 */
function calendarDay(at: number, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone }).formatToParts(at)
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'))
}

/** 临近的时间说成「今天 09:00」「周五 09:00」，更远的显示完整日期。 */
export function describeTime(at: number, timeZone?: string, now = Date.now()): string {
  const days = Math.round((calendarDay(at, timeZone) - calendarDay(now, timeZone)) / 86_400_000)
  if (days < -1 || days > 6) return formatTime(at, timeZone)
  const day = days > 1
    ? new Intl.DateTimeFormat(localeTag(), { weekday: 'short', timeZone }).format(at)
    : new Intl.RelativeTimeFormat(localeTag(), { numeric: 'auto' }).format(days, 'day')
  const time = new Intl.DateTimeFormat(localeTag(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(at)
  return `${day} ${time}`
}

/** 运行记录按开始时间显示；没有启动的（跳过、错过）用计划时间。 */
export function runTime(run: ScheduleRun): number | null {
  return run.startedAt ?? run.scheduledAt ?? run.finishedAt
}

/** 任务路径由目标机规范化，项目路径可能是 `/D:/x` 形态，比较前统一成工作区根。 */
export function isProjectTask(task: Pick<ScheduleSummary, 'cwd'>, project: Pick<Project, 'path'>): boolean {
  const root = toWorkspaceRoot(project.path)
  return isSamePath(root, toWorkspaceRoot(task.cwd))
}

/**
 * 需要用户处理的任务：等待审批或提问、最近一次运行失败，
 * 以及额度耗尽且缺少重置时间、必须手动重新启用的任务。
 */
export function needsAttention(task: ScheduleSummary, handled?: readonly string[]): boolean {
  if (task.activeRun?.status === 'waiting') return true
  const id = resultAttentionRun(task)
  return id !== undefined && !(task.lastRun?.status === 'failed' && handled?.includes(id))
}

/** 最近一次运行以异常结束时返回其运行 ID；查看后只清除侧栏角标。 */
export function resultAttentionRun(task: ScheduleSummary): string | undefined {
  const lastRun = task.cadence?.frequency === 'once' ? currentOnceRun(task) : task.lastRun
  if (task.activeRun || !lastRun) return undefined
  return lastRun.status === 'failed' || (lastRun.status === 'rateLimited' && (task.requiresManualResume || task.cadence?.frequency === 'once'))
    ? lastRun.id : undefined
}

/** 按目标记录已查看过的异常运行 ID。 */
export type SeenRuns = Readonly<Record<string, readonly string[]>>

/** 侧栏角标：等待处理的运行始终计入，异常结果在查看后不再计入。 */
export function attentionCount(
  byTarget: Readonly<Record<string, { tasks: readonly ScheduleSummary[] | null }>>, seen: SeenRuns = {},
): number {
  let count = 0
  for (const [targetId, { tasks }] of Object.entries(byTarget)) {
    for (const task of tasks ?? []) {
      const runId = resultAttentionRun(task)
      if (runId === undefined ? needsAttention(task) : !seen[targetId]?.includes(runId)) count++
    }
  }
  return count
}

// 同一对话重新安排时会保留历史。按任务时区核对计划分钟，避免把上一条成功记录算作本次完成。
const minuteFormatters = new Map<string, Intl.DateTimeFormat>()

function scheduleMinute(at: number, timeZone: string): string | undefined {
  let formatter = minuteFormatters.get(timeZone)
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      })
    } catch {
      // 旧客户端可能不认识目标机的时区，仍允许用户打开编辑器调整。
      return undefined
    }
    minuteFormatters.set(timeZone, formatter)
  }
  const parts = formatter.formatToParts(at)
  const part = (type: string) => parts.find((item) => item.type === type)?.value
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`
}

export function currentOnceRun(task: ScheduleSummary): ScheduleRun | undefined {
  const { cadence, lastRun } = task
  if (cadence?.frequency !== 'once' || task.enabled || task.activeRun || lastRun?.scheduledAt == null) return undefined
  return scheduleMinute(lastRun.scheduledAt, cadence.timeZone) === `${cadence.date} ${cadence.time}` ? lastRun : undefined
}

export function expiredOnce(task: ScheduleSummary, now: number): boolean {
  const { cadence } = task
  if (cadence?.frequency !== 'once' || task.enabled || task.activeRun) return false
  const minute = scheduleMinute(now, cadence.timeZone)
  return minute === undefined || `${cadence.date} ${cadence.time}` <= minute
}

export type StatusFilter = 'all' | 'attention' | 'enabled' | 'paused' | 'completed'

export function matchesStatus(task: ScheduleSummary, filter: StatusFilter, handled?: readonly string[]): boolean {
  if (filter === 'attention') return needsAttention(task, handled)
  if (filter === 'enabled') return task.enabled
  if (filter === 'completed') return currentOnceRun(task)?.status === 'succeeded'
  if (filter === 'paused') return !task.enabled && !task.activeRun && currentOnceRun(task)?.status !== 'succeeded'
  return true
}
