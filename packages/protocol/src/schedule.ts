import { AGENT_CAPABILITIES } from './agents'
import type { AgentKind } from './messages'

/**
 * 定时任务的权限等级，与对话的访问模式同名：
 * default 请求批准、auto 替我批准、fullAccess 完全访问、plan 计划模式（需要 planMode 能力）。
 * 定时运行无人值守，所以 default 对 Codex 仍强制只读沙箱，需要批准时在运行记录里处理。
 */
export type ScheduleAccessMode = 'default' | 'auto' | 'fullAccess' | 'plan'

export function scheduleAccessModes(agent: AgentKind): readonly ScheduleAccessMode[] {
  // pi 没有逐次审批，按自身配置执行，不提供档位。
  if (!AGENT_CAPABILITIES[agent].accessModes) return []
  return AGENT_CAPABILITIES[agent].planMode ? ['plan', 'default', 'auto', 'fullAccess'] : ['default', 'auto', 'fullAccess']
}

/** 未选择时的档位，也是旧任务缺少该字段时的取值：保持各 Agent 原有的定时运行行为。 */
export function defaultScheduleAccess(agent: AgentKind): ScheduleAccessMode {
  return AGENT_CAPABILITIES[agent].planMode ? 'plan' : 'default'
}

export function parseScheduleAccess(agent: AgentKind, value: unknown): ScheduleAccessMode {
  const fallback = defaultScheduleAccess(agent)
  if (value === undefined || value === null) return fallback
  const allowed = scheduleAccessModes(agent)
  return allowed.length && allowed.includes(value as ScheduleAccessMode) ? value as ScheduleAccessMode : fallback
}

/**
 * 任务类型：prompt 按提示词运行；warmup 只为提前启动 Agent 的额度窗口，
 * 让五小时窗口从用户选定的时间开始计时，便于规划当天的工作；
 * resetCredit 在重置卡过期前自动使用，由卡的过期时间触发，没有定时规则，也不启动对话。
 */
export type ScheduleKind = 'prompt' | 'warmup' | 'resetCredit'

/** 只有能读到额度窗口的 Agent 才谈得上预热，pi 没有官方额度接口；重置卡只有 Codex 有。 */
export function scheduleKinds(agent: AgentKind): readonly ScheduleKind[] {
  if (!AGENT_CAPABILITIES[agent].rateLimits) return ['prompt']
  return agent === 'codex' ? ['prompt', 'warmup', 'resetCredit'] : ['prompt', 'warmup']
}

export function parseScheduleKind(agent: AgentKind, value: unknown): ScheduleKind {
  return scheduleKinds(agent).find((kind) => kind === value) ?? 'prompt'
}

/**
 * 预热发送的提示词：固定、极短，只为触发一次轮次启动额度窗口。
 * 不进词典：这是发给 Agent 的英文指令，不随界面语言变化。
 */
export const SCHEDULE_WARMUP_PROMPT = 'Reply with exactly: ok'

export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly' | 'once'

export type ScheduleCadence = {
  frequency: ScheduleFrequency
  time: string
  timeZone: string
  weekday?: number
  /** 单次任务的日历日，按 timeZone 解释，格式 YYYY-MM-DD。 */
  date?: string
  /** 仅额度预热任务：从 time 起当天每隔几小时再运行一次，省略时当天只运行一次。 */
  intervalHours?: number
}

/** 预热间隔以五小时窗口为下限：窗口没结束时再预热不会重新计时，只会白耗额度。 */
export const SCHEDULE_INTERVAL_HOURS = [5, 6, 7, 8, 9, 10, 11, 12] as const

/**
 * 当天各次运行的时刻，以零点起的分钟数表示。只排到当天结束，
 * 并保证最后一次与次日首次至少相隔一个间隔，否则次日首次会落在仍未结束的窗口里。
 */
export function scheduleDayMinutes({ time, intervalHours }: Pick<ScheduleCadence, 'time' | 'intervalHours'>): number[] {
  const [hour, minute] = time.split(':').map(Number)
  const first = hour! * 60 + minute!
  if (!intervalHours) return [first]
  const step = intervalHours * 60
  const times: number[] = []
  for (let offset = 0; offset <= 1440 - step && first + offset < 1440; offset += step) times.push(first + offset)
  return times
}

export type ScheduleRunStatus =
  | 'running' | 'waiting' | 'succeeded' | 'failed' | 'interrupted' | 'skipped' | 'missed' | 'rateLimited'

export type ScheduleRunReason =
  | 'agentUnavailable' | 'profileChanged' | 'projectUnavailable' | 'startFailed' | 'permissionsUnavailable'
  | 'timeout' | 'agentExited' | 'daemonRestarted' | 'turnFailed' | 'busy' | 'threadBusy' | 'threadUnavailable'
  | 'resetCreditRedeemed' | 'resetCreditUnavailable' | 'resetCreditNotNeeded' | 'resetCreditUnconfirmed'
  | 'resetCreditMissed' | 'quotaUnavailable'

/** 预热读到的一个额度窗口。 */
export type ScheduleQuotaWindow = {
  usedPercent: number | null
  resetsAt: number | null
  windowDurationMins: number | null
}

/** 预热运行的结果：读到的窗口。 */
export type ScheduleWarmupResult = {
  primary: ScheduleQuotaWindow | null
  secondary: ScheduleQuotaWindow | null
}

export type ScheduleRun = {
  id: string
  agent: AgentKind
  scheduledAt: number | null
  startedAt: number | null
  finishedAt: number | null
  status: ScheduleRunStatus
  threadId?: string
  reason?: ScheduleRunReason
  /** 本次运行实际使用的权限档位；旧记录没有，按任务当前档位显示。 */
  access?: ScheduleAccessMode
  /** 预热与重置卡任务的运行类型标记；旧记录与提示词任务没有该字段。 */
  kind?: ScheduleKind
  /** 预热成功后读到的额度窗口。 */
  warmup?: ScheduleWarmupResult
}

export type ScheduleSkill = { name: string; path: string }

/** 只保留提示词中仍有标记的已选技能，顺序跟随提示词。 */
export function scheduleSkillsInPrompt(prompt: string, value: unknown): ScheduleSkill[] {
  if (!Array.isArray(value) || !value.length) return []
  const selected = new Map<string, ScheduleSkill>()
  for (const skill of value) {
    if (typeof skill?.name !== 'string' || !skill.name || /[\s\0]/.test(skill.name) ||
      typeof skill.path !== 'string' || skill.path.includes('\0')) continue
    selected.set(skill.name, { name: skill.name, path: skill.path })
  }
  const skills: ScheduleSkill[] = []
  for (const [, name] of prompt.matchAll(/(?:^|\s)[/$](\S+)/g)) {
    const skill = selected.get(name!)
    if (!skill) continue
    skills.push(skill)
    selected.delete(skill.name)
  }
  return skills
}

/** 只转换已选技能的标记，兼容已保存的美元前缀。 */
export function formatScheduleSkillTokens(prompt: string, skills: readonly ScheduleSkill[] | undefined, prefix: '/' | ''): string {
  if (!skills?.length) return prompt
  const names = new Set(skills.map(({ name }) => name))
  const text = prompt.replace(/(^|\s)[/$](\S+)/g, (token, space: string, name: string) =>
    names.has(name) ? space + (prefix ? prefix + name : '') : token)
  return prefix ? text : text.trim()
}

export type ScheduleInput = {
  id?: string
  cwd: string
  name: string
  agent: AgentKind
  /** 省略时按 prompt，兼容没有该字段的旧任务。 */
  kind?: ScheduleKind
  /** 已有会话 ID。null 切回每次新建，省略时保留已保存的选择。 */
  threadId?: string | null
  prompt: string
  /** 用户从当前项目选中的技能。旧任务可能只有提示词。 */
  skills?: ScheduleSkill[]
  /** 重置卡任务没有定时规则，其余类型必填。 */
  cadence?: ScheduleCadence
  enabled: boolean
  /** 省略时沿用各 Agent 的默认档位，见 defaultScheduleAccess。 */
  access?: ScheduleAccessMode
  /** 模型 id；null 或省略表示跟随 Agent 自身配置。 */
  model?: string | null
  /** 思考程度（推理强度）；只有选定模型且该模型提供档位时有效。 */
  effort?: string | null
  piAcknowledged?: boolean
  /** 选择完全访问时必须为 true，确认该任务无人值守地跳过审批。 */
  fullAccessAcknowledged?: boolean
  /** 重置卡任务必须为 true，用户在每次保存时确认。 */
  resetCreditAcknowledged?: boolean
  /** 对话输入区管理的单次定时发送，同一 Agent 会话同时只保留一条。 */
  chatSend?: boolean
}

export type ScheduleSummary = Omit<ScheduleInput,
  'id' | 'piAcknowledged' | 'fullAccessAcknowledged' | 'resetCreditAcknowledged' | 'threadId' | 'access'> & {
  id: string
  /** 旧目标不返回该字段，客户端按 defaultScheduleAccess 兜底。 */
  access?: ScheduleAccessMode
  threadId?: string
  nextRunAt: number | null
  /** 单次任务已到时间，等待对话或目标空闲。 */
  waitingForIdle?: true
  rateLimitedUntil: number | null
  requiresManualResume: boolean
  /** 重置卡任务：最近一张会过期的卡的过期时间（毫秒）。没有这样的卡时为 null，尚未读到时省略。 */
  resetCreditExpiresAt?: number | null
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

export const LIMIT_CONTINUATION_PROMPT = '继续' // i18n-ignore: 这是明确授权后发给 Agent 的固定内容

export type LimitContinuation = {
  turnId: string
  resetsAt: number | null
  sendAt: number | null
  status: 'available' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'missed' | 'failed' | 'unknown'
}

type ContinuationThread = { agent: 'codex' | 'claude'; threadId: string }

export type LimitContinuationChangedEvent = ContinuationThread

export interface ScheduleMethods {
  /** listAll 由支持跨项目列出任务的目标返回，旧目标缺省。warmup、warmupInterval、resetCredit 同理。 */
  'schedule.capabilities': {
    params: Record<string, never>
    result: { continueThread: true; listAll?: true; skills?: true; warmup?: true; warmupInterval?: true; resetCredit?: true;
      once?: true; limitContinuation?: true }
  }
  /** 省略 cwd 时返回目标上的全部任务，包括项目已移除后遗留的任务。 */
  'schedule.list': { params: { cwd?: string }; result: ScheduleSummary[] }
  'schedule.preview': { params: { cadence: ScheduleCadence }; result: number[] }
  'schedule.upsert': { params: ScheduleInput & { runtime?: ScheduleRuntime; claudeSdk?: true }; result: ScheduleSummary }
  'schedule.setEnabled': { params: { id: string; cwd: string; enabled: boolean }; result: ScheduleSummary }
  'schedule.runNow': { params: { id: string; cwd: string }; result: { runId: string } }
  'schedule.runs': { params: { id: string; cwd: string }; result: ScheduleRun[] }
  'schedule.delete': { params: { id: string; cwd: string }; result: Record<string, never> }
  'schedule.pauseProject': { params: { cwd: string }; result: { paused: number } }
  'schedule.continuation.get': { params: ContinuationThread; result: LimitContinuation | null }
  'schedule.continuation.enable': {
    params: ContinuationThread & { turnId: string; cwd: string; resetsAt: number }
    result: LimitContinuation
  }
  'schedule.continuation.cancel': { params: ContinuationThread & { turnId: string }; result: LimitContinuation | null }
}

export type ScheduleChangedEvent = { cwd: string }

/** 模型 id 与思考程度都来自目标机的 model/list，长度仅作兜底校验。 */
export const SCHEDULE_MODEL_MAX = 200

export function parseScheduleModel(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.length <= SCHEDULE_MODEL_MAX ? value.trim() : null
}
