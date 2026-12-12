// 跨目标派发（T55）的纯逻辑：设置编辑、任务排序与唤醒主控的判断和文案。
import { AGENT_CAPABILITIES, defaultDelegationAccess, delegationAccessModes, isTerminalDelegationStatus, type AgentKind, type DelegationApprovalKind, type DelegationPendingApproval, type DelegationStage, type ScheduleAccessMode } from '@qn/protocol'
import { formatDuration, projectPathKey, t } from '@qn/codex-client'
import type { DelegatedTask, DelegationCandidate, DelegationReviewFile, DelegationSettings, DelegationWorker } from '../../../../shared/backendApi'
import { canReview, delegationNeedsAttention } from '../../../../shared/delegationAttention'
import { markdownToPlainText } from '../../lib/markdown'

export { canReview }

export const DELEGATION_AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']
export const MAX_RUNNING_RANGE = [1, 8] as const
/** 唤醒消息里结果摘要的长度上限：完整结果由主控用 read 取，避免把长输出塞进主控上下文。 */
export const WAKE_RESULT_LIMIT = 1200

export const DEFAULT_DELEGATION_SETTINGS: DelegationSettings = {
  enabled: false, coordinators: [], workers: [], maxRunning: 4,
}

export function setCoordinator(settings: DelegationSettings, targetId: string, on: boolean): DelegationSettings {
  const rest = settings.coordinators.filter((id) => id !== targetId)
  return { ...settings, coordinators: on ? [...rest, targetId] : rest }
}

export function workerOf(settings: DelegationSettings, targetId: string): DelegationWorker | undefined {
  return settings.workers.find((worker) => worker.targetId === targetId)
}

/** 新加入的执行方默认只开放 Codex，档位取各 Agent 的默认档位（不在这里放权）。 */
export function setWorker(settings: DelegationSettings, targetId: string, on: boolean): DelegationSettings {
  const rest = settings.workers.filter((worker) => worker.targetId !== targetId)
  return { ...settings, workers: on ? [...rest, workerOf(settings, targetId) ?? { targetId, agents: ['codex'] }] : rest }
}

export function setWorkerAgent(settings: DelegationSettings, targetId: string, agent: AgentKind, on: boolean): DelegationSettings {
  return updateWorker(settings, targetId, (worker) => {
    const agents = worker.agents.filter((item) => item !== agent)
    return { ...worker, agents: on ? DELEGATION_AGENTS.filter((item) => item === agent || agents.includes(item)) : agents }
  })
}

/** 设置里显示的执行方档位：与 backend 的缺省一致，未配置时按「使用已连接目标」取完全访问，否则「替我批准」。 */
export function workerAccess(worker: DelegationWorker, agent: AgentKind, useConnectedTargets = false): ScheduleAccessMode {
  const value = worker.access?.[agent]
  const modes = delegationAccessModes(agent)
  if (value && modes.includes(value)) return value
  return useConnectedTargets && modes.includes('fullAccess') ? 'fullAccess' : defaultDelegationAccess(agent) ?? 'default'
}

/** 对话框里执行方的档位：候选给的档位不在派发可选范围（如旧设置的 plan）时回到缺省。 */
export function pickAccess(agent: AgentKind, chosen: ScheduleAccessMode | undefined): ScheduleAccessMode | undefined {
  const modes = delegationAccessModes(agent)
  return chosen && modes.includes(chosen) ? chosen : defaultDelegationAccess(agent)
}

export function setWorkerAccess(settings: DelegationSettings, targetId: string, agent: AgentKind, access: ScheduleAccessMode): DelegationSettings {
  return updateWorker(settings, targetId, (worker) => ({ ...worker, access: { ...worker.access, [agent]: access } }))
}

function updateWorker(settings: DelegationSettings, targetId: string, change: (worker: DelegationWorker) => DelegationWorker): DelegationSettings {
  return { ...settings, workers: settings.workers.map((worker) => worker.targetId === targetId ? change(worker) : worker) }
}

export function clampMaxRunning(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DELEGATION_SETTINGS.maxRunning
  return Math.min(MAX_RUNNING_RANGE[1], Math.max(MAX_RUNNING_RANGE[0], Math.round(value)))
}

/** 进行中的排前面，其余按更新时间倒序。 */
export function sortTasks(tasks: Iterable<DelegatedTask>): DelegatedTask[] {
  return [...tasks].sort((a, b) => {
    const done = Number(isTerminalDelegationStatus(a.status)) - Number(isTerminalDelegationStatus(b.status))
    return done || b.updatedAt - a.updatedAt
  })
}

/**
 * 任务从未结束进入终态、且知道主控会话时才唤醒；同一任务每进入一次终态最多唤醒一次。
 * 用 id + 轮次做去重键：主控 send 追问后的新一轮结束时还要再唤醒。
 */
export function wakeKey(task: DelegatedTask): string {
  return `${task.id}:${task.turns}`
}

export function shouldWake(previous: DelegatedTask | undefined, task: DelegatedTask, woken: ReadonlySet<string>): boolean {
  // 终端主控通过派发工具读取结果；用户在界面派发的任务由用户自己审阅。
  if (task.initiator === 'user' || task.originTerminalId) return false
  if (!task.originThreadId || !isTerminalDelegationStatus(task.status) || woken.has(wakeKey(task))) return false
  return !previous || !isTerminalDelegationStatus(previous.status) || previous.turns !== task.turns
}

/** 终态且工作区还在时才能清理；运行中的任务由执行方拒绝，这里只决定是否显示入口。 */
export function canCleanup(task: DelegatedTask): boolean {
  return !!task.worktree?.path && isTerminalDelegationStatus(task.status)
}

export function statusLabel(status: DelegatedTask['status']): string {
  switch (status) {
    case 'starting': return t('启动中')
    case 'running': return t('运行中')
    case 'waiting': return t('等待你处理')
    case 'completed': return t('已完成')
    case 'failed': return t('失败')
    case 'interrupted': return t('已中断')
  }
}

export function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

/**
 * 唤醒主控的消息：给 Agent 读，固定用英文，和派发工具说明一致；
 * 摘要截断，提示用 read 拿完整结果。
 */
export function wakeText(task: DelegatedTask, workerName: string): string {
  const lines = [
    `[QingCode delegation] Task ${task.id} on ${workerName} (${task.agent}) finished with status: ${task.status}.`, // i18n-ignore: 发给 Agent 的固定英文
  ]
  if (task.error) lines.push(`Error: ${clip(task.error, 300)}`) // i18n-ignore: 发给 Agent 的固定英文
  if (task.result) lines.push('Result summary:', clip(task.result, WAKE_RESULT_LIMIT)) // i18n-ignore: 发给 Agent 的固定英文
  if (task.worktree) {
    // worktree 任务的代码改动经补丁交接（任务卡 §7），提示主控用 diff 取回。
    lines.push(`Worktree branch: ${task.worktree.branch}, changed files: ${task.changes ?? 0}. Use \`diff ${task.id} --out <file>\` and apply it with \`git apply --3way\` to review the changes.`) // i18n-ignore: 发给 Agent 的固定英文
  }
  lines.push(`Use the QingCode agents tool \`read ${task.id}\` for the full result, or \`send ${task.id}\` to follow up.`) // i18n-ignore: 发给 Agent 的固定英文
  return lines.join('\n')
}

// ---- 第三期：可视化派发（T55 §12） ----

/** 一次派发最多选几个执行方：多选用于对比，过多会挤占并发上限。 */
export const MAX_DISPATCH_WORKERS = 4

export type DispatchPick = { targetId: string; agent: AgentKind }

export const pickKey = ({ targetId, agent }: DispatchPick): string => `${targetId}\u0000${agent}`

/** 任务框的初始骨架：任务和分工两段，分工行随所选执行方自动增减。 */
export function dispatchPromptTemplate(workerNames: readonly string[] = []): string {
  return [t('任务：').trimEnd(), '', t('分工：').trimEnd(), ...workerNames.map(divisionLine)].join('\n')
}

const divisionLine = (worker: string) => t('- {worker}：', { worker }).trimEnd()
const stripColon = (line: string) => line.trim().replace(/[:：]$/, '').trim()
const isDivisionHeading = (line: string) => {
  const text = stripColon(line)
  return text === '分工' || text === stripColon(t('分工：')) // i18n-ignore: 匹配用户可能手写的中文标题
}

/**
 * 执行方选择变化时同步分工段：新选的追加一行「- 称呼：」便于填写，取消的只删还没填内容的行，
 * 已写了内容的行保留给用户自己处理。没有分工段时在末尾补上。
 */
export function syncDivision(prompt: string, previous: readonly string[], next: readonly string[]): string {
  const removed = new Set(previous.filter((label) => !next.includes(label)).map(divisionLine))
  const lines = prompt.split('\n').filter((line) => !removed.has(line.trim()))
  const present = (label: string) => lines.some((line) => {
    const text = line.trim()
    return text === divisionLine(label) || text.startsWith(`- ${label}:`) || text.startsWith(`- ${label}：`)
  })
  const added = next.filter((label) => !previous.includes(label) && !present(label)).map(divisionLine)
  if (!added.length) return lines.join('\n')
  const heading = lines.findIndex(isDivisionHeading)
  if (heading < 0) {
    const body = lines.join('\n').trimEnd()
    return [...(body ? [body, ''] : []), t('分工：').trimEnd(), ...added].join('\n')
  }
  // 插在分工段（标题后连续的非空行）末尾。
  let end = heading + 1
  while (end < lines.length && lines[end]!.trim()) end++
  lines.splice(end, 0, ...added)
  return lines.join('\n')
}

/** 正文只有骨架（任务、分工标题和所选执行方的空分工行）时视为未填写。 */
export function isPromptSkeleton(prompt: string, labels: readonly string[]): boolean {
  const empty = new Set(labels.map(divisionLine))
  return prompt.split('\n').every((line) => {
    const text = line.trim()
    return !text || stripColon(text) === '任务' || stripColon(text) === stripColon(t('任务：')) || isDivisionHeading(text) || empty.has(text) // i18n-ignore: 匹配中文骨架标题
  })
}

/** 列表与卡片上的任务名：取第一行有内容的文字，去掉模板里的「任务：」前缀。 */
export function taskTitle(prompt: string, title?: string): string {
  if (title?.trim()) return title.trim()
  return prompt.split(/\r?\n/).map((line) => line.trim().replace(/^(?:任务|Task)\s*[:：]\s*/i, '').trim()).find(Boolean) ?? prompt.trim()
}

export type ArrangeWorker = { label: string; targetId: string; agent: AgentKind; cwd: string; model?: string; effort?: string; serviceTier?: string }

/**
 * 「交给当前对话安排」发给主控的消息：主控看得到对话上下文，由它为每个执行方各写一份说明再用派发工具派出，
 * 避免同一份分工正文原样发给所有执行方、执行方看不到背景。用户以自己的身份发出，按界面语言书写。
 */
export function arrangeMessage({ prompt, workers, worktree, base, worker }: {
  prompt: string
  workers: readonly ArrangeWorker[]
  worktree: boolean
  base?: string
  worker?: boolean
}): string {
  const place = worker ? t('独立工作区，在执行机完成') : worktree
    ? base ? t('独立工作区，基线 {base}', { base }) : t('独立工作区，基线为当前提交')
    : t('直接在项目目录')
  return [
    t('请用 QingCode 派发工具把下面的任务交给指定的执行方。结合我们当前对话的上下文，为每个执行方单独写一份完整的任务说明：只写它负责的部分、必要背景、涉及的文件和验收标准，不要把别人的分工发给它。派发后等待结果，汇总给我。'),
    '',
    // 任务框自带「任务：」骨架时不再重复标题。
    ...(/^(?:任务|Task)\s*[:：]/i.test(prompt.trim()) ? [] : [t('任务：').trimEnd()]),
    prompt.trim(),
    '',
    t('执行方：'),
    ...workers.map(({ label, targetId, agent, cwd, model, effort, serviceTier }) => {
      // 用户在对话框里指定的模型和推理强度要原样转给派发工具，未指定时由执行方按自身配置。
      const options = model ? [effort ? t('模型 {model}，推理强度 {effort}', { model, effort }) : t('模型 {model}', { model })] : []
      if (serviceTier) options.push(t('速度档位 {tier}', { tier: serviceTier }))
      return t('- {label}（目标 {target}，Agent {agent}，目录 {cwd}，{place}）', {
        label, target: targetId, agent, cwd, place: [...options, place].join(t('，')),
      })
    }),
    ...(workers.some(({ model }) => model) ? [t('指定了模型或推理强度的执行方，派发时请原样传入对应参数。')] : []),
    ...(workers.some(({ serviceTier }) => serviceTier) ? [t('指定了速度档位的执行方，派发时请把档位 ID 原样传给 serviceTier（CLI 为 --service-tier）。')] : []),
    // 基线已由桌面传到各执行方；主控不带基线会按执行方自己的 HEAD 建工作区，补丁就对不上。
    ...(worker ? [t('派发时使用 --worktree worker，终端工具传入 worktree.delivery = worker。省略基线，使用执行机当前分支。')]
      : worktree && base ? [t('独立工作区派发时请带上基线 {base}，执行方仓库已有这个提交。', { base })] : []),
  ].join('\n')
}

export function togglePick(picks: readonly DispatchPick[], pick: DispatchPick): DispatchPick[] {
  const key = pickKey(pick)
  return picks.some((item) => pickKey(item) === key)
    ? picks.filter((item) => pickKey(item) !== key)
    : picks.length >= MAX_DISPATCH_WORKERS ? [...picks] : [...picks, pick]
}

/** 点执行方卡片：已选该连接的任一 Agent 时全部取消，否则选上第一个可用 Agent。 */
export function toggleCandidate(picks: readonly DispatchPick[], targetId: string, available: readonly AgentKind[]): DispatchPick[] {
  if (picks.some((pick) => pick.targetId === targetId)) return picks.filter((pick) => pick.targetId !== targetId)
  const agent = available[0]
  return agent ? togglePick(picks, { targetId, agent }) : [...picks]
}

/** 候选是否可选：离线、无镜像、无可用 Agent 都不能派。 */
export function candidateUsable(candidate: DelegationCandidate): boolean {
  return candidate.ready && !candidate.problem && !!candidate.mirror && candidate.agents.length > 0
}

export function problemLabel(candidate: DelegationCandidate): string | null {
  if (!candidate.ready || candidate.problem === 'offline') return t('未连接')
  switch (candidate.problem) {
    case 'no_mirror': return t('没有找到同一仓库的受信任项目')
    case 'no_agents': return t('没有开放派发的 Agent')
    case 'not_git': return t('镜像目录不是 Git 仓库')
    case undefined: return candidate.mirror ? null : t('没有找到同一仓库的受信任项目')
  }
}

/** 独立工作区要求所有选中执行方的镜像都是 Git 仓库。 */
export function worktreeAvailable(candidates: readonly DelegationCandidate[], picks: readonly DispatchPick[]): boolean {
  return picks.every((pick) => candidates.find((item) => item.targetId === pick.targetId)?.mirror?.git === true)
}

/**
 * 派发按钮不可用的原因；null 表示可以派发。手动派发不受「Agent 自主派发」开关约束（T55 §12.9），这里不看开关。
 * usable 为选中项里仍可派发的个数：已选的执行方后来离线或失去镜像时，要说明按钮为什么不可用。
 */
export function dispatchBlock(prompt: string, picks: readonly DispatchPick[], usable = picks.length): string | null {
  if (!prompt.trim()) return t('请填写任务内容')
  if (!picks.length) return t('请至少选择一个执行方')
  if (usable < picks.length) return t('有选中的执行方暂时不可用，请取消或重新选择')
  return null
}

export function stageLabel(stage: DelegationStage): string {
  switch (stage) {
    case 'base': return t('正在同步基线')
    case 'worktree': return t('正在创建独立工作区')
    case 'agent': return t('正在启动 Agent')
  }
}

/** 托盘与侧栏子行的一行动态：准备阶段 > 最近动态 > 错误 > 结果摘要。 */
export function taskActivity(task: DelegatedTask): string {
  if (task.status === 'starting' && task.stage) return stageLabel(task.stage)
  if (task.status === 'waiting' && task.pendingApproval) {
    return t('{kind}：{summary}', { kind: approvalKindLabel(task.pendingApproval.kind), summary: clip(task.pendingApproval.summary, 180) })
  }
  // 不能代批的请求（用户发起的任务、提问）要用户到执行方对话里处理，摘要前点明在等谁。
  if (task.status === 'waiting') return task.activity ? t('等你处理：{summary}', { summary: clip(task.activity, 180) }) : t('等你处理')
  if (task.activity && !isTerminalDelegationStatus(task.status)) return clip(task.activity, 200)
  if (task.status === 'failed' && task.error) return dispatchErrorText(task.error) ?? clip(task.error, 200)
  if (task.result && isTerminalDelegationStatus(task.status)) {
    const summary = markdownToPlainText(task.result)
    if (summary) return clip(summary.replace(/\s+/g, ' '), 200)
  }
  if (task.activity) return clip(task.activity, 200)
  return statusLabel(task.status)
}

/** 按桌面发起时间固定位置。执行方接手后会回传自己的 createdAt，两台机器的时钟可能不同。 */
function compareDispatchOrder(a: DelegatedTask, b: DelegatedTask): number {
  return (a.dispatchedAt ?? a.createdAt) - (b.dispatchedAt ?? b.createdAt) || a.id.localeCompare(b.id)
}

export function tasksForThread(tasks: Iterable<DelegatedTask>, targetId: string, threadId: string, terminalId?: string): DelegatedTask[] {
  return [...tasks].filter((task) => !task.dismissed && task.originTargetId === targetId &&
    (task.originThreadId === threadId || (!task.originThreadId && terminalId && task.originTerminalId === terminalId))).sort(compareDispatchOrder)
}

/**
 * 执行方会话的键（agent:threadId），用于从会话列表里隐藏：它们已作为子行挂在发起对话下，
 * 再在执行方项目里单独列一遍会和用户自己的对话混在一起。关闭（dismissed）的任务同样不列出，
 * 仍可从派发看板的「已关闭」里打开。
 */
export function workerThreadKeys(tasks: Iterable<DelegatedTask>, targetId: string): string[] {
  const keys: string[] = []
  for (const task of tasks) {
    if (task.workerTargetId === targetId && task.threadId) keys.push(`${task.agent}:${task.threadId}`)
  }
  return keys.sort()
}

/** 执行方会话对应的任务名；同一会话被多次追问时任务相同，取最近一条。 */
export function workerTaskTitle(tasks: Iterable<DelegatedTask>, targetId: string, agent: AgentKind, threadId: string): string | null {
  const task = sortTasks([...tasks].filter((item) => item.workerTargetId === targetId && item.agent === agent && item.threadId === threadId))[0]
  return task ? taskTitle(task.prompt, task.title) : null
}

/** 会话 id 可能要等 Agent 第一轮保存后才知道，终端托盘直接按终端 id 跟踪。 */
export function tasksForTerminal(tasks: Iterable<DelegatedTask>, targetId: string, terminalId: string): DelegatedTask[] {
  return [...tasks].filter((task) => !task.dismissed && task.originTargetId === targetId && task.originTerminalId === terminalId).sort(compareDispatchOrder)
}

/** 从项目菜单派发、没有发起对话的任务挂在项目下。 */
export function tasksForProject(tasks: Iterable<DelegatedTask>, targetId: string, cwd: string): DelegatedTask[] {
  const key = projectPathKey(cwd)
  return [...tasks].filter((task) => !task.dismissed && task.originTargetId === targetId && !task.originThreadId && !task.originTerminalId &&
    !!task.originCwd && projectPathKey(task.originCwd) === key).sort(compareDispatchOrder)
}

export type TraySummary = { total: number; active: number; waiting: number; done: number; failed: number }

export function traySummary(tasks: readonly DelegatedTask[]): TraySummary {
  const summary: TraySummary = { total: tasks.length, active: 0, waiting: 0, done: 0, failed: 0 }
  for (const task of tasks) {
    if (task.status === 'waiting') summary.waiting++
    else if (task.status === 'starting' || task.status === 'running') summary.active++
    else if (task.status === 'completed') summary.done++
    else summary.failed++
  }
  return summary
}

/** 托盘和侧栏的审阅入口：有改动时叫「审阅改动」，没有改动但工作区还在时用于清理。 */
export function reviewEntry(task: DelegatedTask): 'review' | 'cleanup' | null {
  if (canReview(task)) return 'review'
  return canCleanup(task) ? 'cleanup' : null
}

/** 应用改动还需要知道发起方项目目录；Agent 经 CLI 派发的旧任务没有，只能审阅。 */
export function canApply(task: DelegatedTask): boolean {
  return canReview(task) && !!(task.originCwd || task.workerBranch)
}

export function groupOf(tasks: Iterable<DelegatedTask>, task: DelegatedTask): DelegatedTask[] {
  if (!task.groupId) return [task]
  return [...tasks].filter((item) => item.groupId === task.groupId).sort((a, b) => a.createdAt - b.createdAt)
}

/** 同组里另外还留着工作区的任务：采纳其中一个后可以一起丢弃。 */
export function groupLeftovers(tasks: Iterable<DelegatedTask>, task: DelegatedTask): DelegatedTask[] {
  if (!task.groupId) return []
  return groupOf(tasks, task).filter((item) => item.id !== task.id && canCleanup(item))
}

// —— 派发看板（T55 §12.7）——

export type BoardColumn = 'attention' | 'running' | 'done' | 'ignored'

/**
 * 需要你：等审批或回答、失败、在界面发起或要在执行机应用的任务还待审阅。主控自行取回补丁的任务结束后归入已完成。
 */
export function boardColumn(task: DelegatedTask): BoardColumn {
  if (task.status === 'starting' || task.status === 'running') return 'running'
  if (delegationNeedsAttention(task)) return task.attentionIgnored ? 'ignored' : 'attention'
  return 'done'
}

export type BoardFilter = { project: string; target: string; closed: boolean; query?: string }

type BoardTaskNames = { project: string; worker: string }

export const ALL = 'all'

export function boardProjectKey(task: DelegatedTask): string {
  return `${task.originTargetId}\u0000${task.originCwd ? projectPathKey(task.originCwd) : ''}`
}

export function boardTasks(
  tasks: Iterable<DelegatedTask>,
  filter: BoardFilter,
  namesFor?: (task: DelegatedTask) => BoardTaskNames,
): Record<BoardColumn, DelegatedTask[]> {
  const columns: Record<BoardColumn, DelegatedTask[]> = { attention: [], running: [], done: [], ignored: [] }
  const terms = filter.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? []
  for (const task of sortTasks(tasks)) {
    if (!!task.dismissed !== filter.closed) continue
    if (filter.project !== ALL && boardProjectKey(task) !== filter.project) continue
    if (filter.target !== ALL && task.workerTargetId !== filter.target) continue
    if (terms.length) {
      const names = namesFor?.(task)
      // 关键词可来自不同字段，例如「WinDev Claude」。同时支持复制来的任务编号和分支名。
      const fields = [
        taskTitle(task.prompt, task.title), taskActivity(task), task.result, names?.worker, task.workerTargetId,
        task.agent, names?.project, task.originCwd, task.worktree?.branch, task.applied?.branch, task.id,
      ].join('\n').toLowerCase()
      if (!terms.every((term) => fields.includes(term))) continue
    }
    columns[boardColumn(task)].push(task)
  }
  // 运行中的按开始时间排，其余按最近变化排。
  columns.running.sort((a, b) => a.createdAt - b.createdAt)
  return columns
}

export function boardAttention(tasks: Iterable<DelegatedTask>): number {
  let count = 0
  for (const task of tasks) if (!task.dismissed && boardColumn(task) === 'attention') count++
  return count
}

/** 运行中的从创建算到现在，已结束的算到最后一次变化。 */
export function taskElapsed(task: DelegatedTask, now: number): number {
  const end = isTerminalDelegationStatus(task.status) ? task.updatedAt : now
  return Math.max(0, end - task.createdAt)
}

// —— 审阅批注发回执行方 ——

export type ReviewNote = { id: string; path: string; quote: string; comment: string }

export const MAX_REVIEW_NOTES = 50

/** 批注合成一条消息发回执行方原对话；消息给 Agent 看，用英文说明，引用与批注保持原文。 */
export function reviewNotesMessage(notes: readonly ReviewNote[]): string {
  const items = notes.map((note, index) => {
    const quote = note.quote.replace(/```/g, "'''")
    // 引用首行已带路径和行号。
    return `${index + 1}.\n\`\`\`\n${quote}\n\`\`\`\nComment: ${note.comment}`
  })
  return [
    'Review comments on your changes. Address each comment in the same workspace, keep everything else as is, then briefly summarize what you changed.',
    ...items,
  ].join('\n\n')
}

export function fileStatusMark(status: DelegationReviewFile['status']): string {
  switch (status) {
    case 'added': return 'A'
    case 'modified': return 'M'
    case 'deleted': return 'D'
    case 'renamed': return 'R'
  }
}

export function shortSha(sha: string): string {
  return /^[0-9a-f]{12,}$/i.test(sha) ? sha.slice(0, 8) : sha
}

/** 派发界面里把常见错误码换成能照着处理的说明。 */
export function dispatchErrorText(code: string | undefined): string | null {
  switch (code) {
    case 'bundle_too_large': return t('执行方缺少当前提交，且需要传送的历史超过 11 MiB。请先把提交推到双方共用的远端，或在高级选项里改用双方都有的基线。')
    case 'base_missing': return t('本机仓库里没有该任务的基线提交，无法应用。请先拉取对应提交，或改用补丁手动应用。')
    case 'no_mirror': return t('执行方没有登记同一仓库的受信任项目。请在执行方添加该仓库并信任它。')
    case 'not_git_repo': return t('执行目录不是 Git 仓库，只能选择直接在项目目录运行。')
    case 'busy': return t('同时运行的派发任务已达上限，请稍后再试或在设置里调高上限。')
    case 'not_connected': return t('执行方未连接，请先连接后再派发。')
    case 'forbidden': return t('执行方不允许这次派发：请检查设置里的执行方、Agent 和受信任项目。')
    case 'no_worktree': return t('执行方的独立工作区已清理，无法再取回改动。')
    case 'no_changes': return t('执行方没有留下改动')
    case 'unmerged': return t('本机仓库有未解决的冲突，请先处理后再应用。')
    case 'apply_failed': return t('改动无法应用到本机仓库，可能是基线差异太大。可以改为应用到新分支。')
    case 'too_large': return t('改动超过传输上限，请在执行方对话里让它提交到分支后再处理。')
    case 'already_resolved': return t('这个审批已经处理过了')
    case 'worker_task_missing': return t('执行方找不到这个任务，可能已重启')
    case 'worker_branch': return t('请确认执行机项目已检出任务的目标分支。')
    case 'worker_dirty': return t('请先处理执行机项目中的未提交改动。')
    case 'review_changed': return t('改动已变化，请重新审阅后再应用。')
    case 'already_applied': return t('改动已应用到执行机项目。')
    case 'dispatch_failed': return t('派发没有送达执行方')
    case 'agent_exited': return t('执行方的 Agent 进程退出了，可能没有安装或登录')
    case 'agent_unavailable': return t('执行方找不到这个 Agent，请先在执行方安装并登录')
    case 'start_failed': return t('执行方的 Agent 没能开始这次任务')
    case 'profile_changed': return t('执行方的 Agent 正用其他配置运行别的派发任务，请稍后再试')
    case 'permissions_unavailable': return t('执行方的 Agent 不支持设置里选的权限档位')
    case 'timeout': return t('任务超时，已停止')
    case 'turn_failed': return t('Agent 报告这一轮执行失败')
    // 建立独立工作区或取改动时执行方上的 Git 失败，原始代码对用户没有意义。
    case 'git_failed': return t('执行方的 Git 命令失败，常见于建立独立工作区时基线或目录有问题')
    case 'git_missing': return t('执行方没有安装 Git，无法建立独立工作区')
    default: return null
  }
}

/** 执行方运行在终端里：终端还在，或 Agent 不提供对话（如 Claude）。这类执行方打开终端，审批在卡片上答复。 */
export function runsInTerminal(task: Pick<DelegatedTask, 'agent' | 'termId'>): boolean {
  return !!task.termId || !AGENT_CAPABILITIES[task.agent].chat
}

/** 卡片与子行能否打开执行方：终端在跑，或有会话可在对话页或终端里打开。 */
export function canOpenWorker(task: Pick<DelegatedTask, 'termId' | 'threadId'>): boolean {
  return !!task.termId || !!task.threadId
}

export function workerOpenLabel(task: Pick<DelegatedTask, 'agent' | 'termId' | 'status'>): string {
  if (runsInTerminal(task)) return t('打开执行方终端')
  return task.status === 'waiting' ? t('打开执行方对话处理审批') : t('打开执行方对话')
}

/** 卡片上可直接批准或拒绝的审批：只给终端执行方，对话执行方仍到对话页处理。 */
export function cardApproval(task: Pick<DelegatedTask, 'agent' | 'termId' | 'status' | 'pendingApproval'>): DelegationPendingApproval | null {
  return task.status === 'waiting' && task.pendingApproval && runsInTerminal(task) ? task.pendingApproval : null
}

export function approvalKindLabel(kind: DelegationApprovalKind): string {
  switch (kind) {
    case 'command': return t('待批准命令')
    case 'patch': return t('待批准改文件')
    case 'permission': return t('待批准权限')
  }
}

/** 主控代批的唤醒去重键：同一个审批请求只通知一次。 */
export function approvalWakeKey(task: DelegatedTask): string | null {
  return task.pendingApproval ? `approve:${task.id}:${String(task.pendingApproval.requestId)}` : null
}

/** 开启代批、Agent 派发、有发起对话且出现新的待审批项时，通知主控来决定。 */
export function shouldWakeForApproval(task: DelegatedTask, settings: DelegationSettings, woken: ReadonlySet<string>): boolean {
  const key = approvalWakeKey(task)
  return !!key && settings.enabled && settings.coordinatorApprovals === true && task.initiator !== 'user' && !task.originTerminalId &&
    !!task.originThreadId && !!task.originAgent && task.status === 'waiting' && !woken.has(key)
}

/** 发给主控的代批请求：给 Agent 读，固定英文；命令前缀已在说明块里，这里只给参数。 */
export function approvalWakeText(task: DelegatedTask, workerName: string): string {
  const approval = task.pendingApproval!
  return [
    `[QingCode delegation] Task ${task.id} on ${workerName} (${task.agent}) is waiting for a ${approval.kind} approval (request ${String(approval.requestId)}).`, // i18n-ignore: 发给 Agent 的固定英文
    `Request summary: ${clip(approval.summary, 500)}`, // i18n-ignore: 发给 Agent 的固定英文
    `Decide with the QingCode agents tool: \`approve ${task.id} --request ${String(approval.requestId)} --decision accept|decline\`. Approve only what the task clearly needs; otherwise decline. Then wait again.`, // i18n-ignore: 发给 Agent 的固定英文
  ].join('\n')
}

/**
 * 侧栏子行借用执行方会话的实时状态，覆盖在终端里续聊或派发状态还未同步时的运行与待办提示。
 */
export function workerRowStatus(status: DelegatedTask['status'], session: string | null | undefined): DelegatedTask['status'] {
  if (!isTerminalDelegationStatus(status)) return status
  if (session === 'running') return 'running'
  if (session === 'pending' || session === 'input') return 'waiting'
  return status
}

// —— 任务卡悬浮详情 ——

export type TaskDetailRow = {
  key: string
  label: string
  value: string
  copyLabel?: string
  tone?: 'warn' | 'danger' | 'ok'
}

function dispatchRouteLabel(route: NonNullable<DelegatedTask['dispatchRoute']>): string {
  const labels = {
    local: t('本机连接'),
    direct: t('TLS 直连'),
    ssh: t('SSH'),
  }
  return labels[route]
}

/** 总览先展示待处理事项与本轮结果，再展示可复制的工作区信息。 */
export function taskDetailRows(task: DelegatedTask, now: number, groupSize = 0) {
  const progress: TaskDetailRow[] = []
  const fields: TaskDetailRow[] = []
  const stats: TaskDetailRow[] = []
  const done = isTerminalDelegationStatus(task.status)
  const result = done ? task.result?.trim() : undefined
  const activity = taskActivity(task)
  if (task.status === 'waiting') {
    const approval = task.pendingApproval
    progress.push({ key: 'activity', label: approval ? approvalKindLabel(approval.kind) : t('需要你'),
      value: approval?.summary || task.activity || activity, tone: 'warn' })
  } else if (!result && !(task.status === 'failed' && task.error) && activity !== statusLabel(task.status)) {
    progress.push({ key: 'activity', label: t('最近动态'), value: activity })
  }
  if (task.status === 'failed' && task.error) {
    progress.push({ key: 'error', label: t('错误'), value: dispatchErrorText(task.error) ?? clip(task.error, 600), tone: 'danger' })
  }
  const completion = done ? task.completion : undefined
  if (completion && (completion.verification !== 'unreported' || task.expectPatch)) {
    const verification = {
      passed: { value: t('验证通过'), tone: 'ok' },
      failed: { value: t('验证失败'), tone: 'danger' },
      not_run: { value: t('未运行验证') },
      unreported: { value: t('未报告验证结果') },
    } as const
    progress.push({ key: 'verification', label: t('执行方验证'), ...verification[completion.verification] })
  }
  const patch = completion?.patch
  if (patch?.status === 'ready') {
    fields.push({ key: 'patchRevision', label: t('补丁版本'), value: patch.revision, copyLabel: t('复制补丁版本') })
  } else if (patch) {
    const message = { missing: t('缺少预期补丁'), too_large: t('补丁超过传输上限'), unavailable: t('无法核验补丁') }
    progress.push({ key: 'patch', label: t('补丁交付'), value: message[patch.status], tone: 'warn' })
  }
  if (result) progress.push({ key: 'result', label: t('结果'), value: result, copyLabel: t('复制结果') })
  if (task.dispatchRoute) fields.push({ key: 'dispatchRoute', label: t('派发时连接'), value: dispatchRouteLabel(task.dispatchRoute) })
  if (task.cwd) fields.push({ key: 'cwd', label: t('工作目录'), value: task.cwd, copyLabel: t('复制路径') })
  if (task.worktree?.branch) fields.push({ key: 'branch', label: t('分支名称'), value: task.worktree.branch, copyLabel: t('复制分支') })
  if (task.worktree?.base) fields.push({ key: 'base', label: t('基线'), value: task.worktree.base, copyLabel: t('复制基线') })
  fields.push({ key: 'id', label: t('任务 ID'), value: task.id, copyLabel: t('复制任务 ID') })
  if (task.changes !== undefined && done) {
    stats.push({ key: 'changes', label: t('改动'), value: t('{count} 个文件', { count: task.changes }) })
  }
  if (task.applied) {
    fields.push({ key: 'applied', label: t('已应用'), tone: 'ok', value: task.applied.mode === 'worker'
      ? t('已应用到执行机分支 {branch}', { branch: task.applied.branch ?? '' }) : task.applied.mode === 'branch'
      ? t('已应用到分支 {branch}', { branch: task.applied.branch ?? '' }) : t('已应用到当前工作区') })
  }
  if (task.coordinatorApproved) {
    stats.push({ key: 'approved', label: t('代批'), tone: 'warn', value: t('主控代批 {count} 次', { count: task.coordinatorApproved }) })
  }
  if (groupSize > 1) {
    fields.push({ key: 'group', label: t('同组'), value: t('同一任务派给了 {count} 个执行方，可在审阅里对比', { count: groupSize }) })
  }
  stats.push({ key: 'turns', label: t('轮数'), value: t('{count} 轮', { count: task.turns }) })
  stats.push({ key: 'elapsed', label: t('用时'), value: formatDuration(taskElapsed(task, now)) })
  return { progress, fields, stats }
}
