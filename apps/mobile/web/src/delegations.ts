// 手机端的派发任务：只列出在终端里运行的执行方（Claude），可在卡片上批准或拒绝待审批项、打开执行方终端。
// 对话执行方仍在电脑的派发看板里查看；任务列表与变更事件都经电脑网关。
import { AGENT_CAPABILITIES } from '@qn/codex-client'
import type { DelegationTask } from '@qn/protocol'
import { create } from 'zustand'
import { getGateway } from './client'
import type { AgentKind, Connection, Project } from './types'

export type MobileDelegationTask = Pick<DelegationTask, 'id' | 'agent' | 'cwd' | 'status' | 'updatedAt' | 'threadId' | 'termId' | 'activity' | 'pendingApproval'> & {
  workerTargetId: string
  prompt: string
  title?: string
  dismissed?: number
}

const AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']
const STATUSES: readonly DelegationTask['status'][] = ['starting', 'running', 'waiting', 'completed', 'failed', 'interrupted']
const APPROVAL_KINDS = ['command', 'patch', 'permission'] as const

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** 只取界面用到的字段，格式不对的条目直接丢弃。 */
export function parseDelegationTask(value: unknown): MobileDelegationTask | null {
  if (!isRecord(value)) return null
  const { id, agent, cwd, status, updatedAt, workerTargetId, prompt } = value
  if (!text(id) || !AGENTS.includes(agent as AgentKind) || !text(cwd) || !STATUSES.includes(status as DelegationTask['status']) ||
      typeof updatedAt !== 'number' || !text(workerTargetId) || typeof prompt !== 'string') return null
  const task: MobileDelegationTask = { id, agent: agent as AgentKind, cwd, status: status as DelegationTask['status'], updatedAt, workerTargetId, prompt }
  if (text(value.threadId)) task.threadId = value.threadId
  if (text(value.termId)) task.termId = value.termId
  if (text(value.title)) task.title = value.title
  if (typeof value.activity === 'string') task.activity = value.activity
  if (typeof value.dismissed === 'number') task.dismissed = value.dismissed
  const approval = value.pendingApproval
  if (isRecord(approval) && (typeof approval.requestId === 'string' || typeof approval.requestId === 'number') &&
      APPROVAL_KINDS.includes(approval.kind as typeof APPROVAL_KINDS[number]) && typeof approval.summary === 'string') {
    task.pendingApproval = { requestId: approval.requestId, kind: approval.kind as typeof APPROVAL_KINDS[number], summary: approval.summary }
  }
  return task
}

const finished = (status: DelegationTask['status']) => status === 'completed' || status === 'failed' || status === 'interrupted'

/** 执行方运行在终端里：终端还在，或 Agent 不提供对话（如 Claude）。 */
export function runsInTerminal(task: Pick<MobileDelegationTask, 'agent' | 'termId'>): boolean {
  return !!task.termId || !AGENT_CAPABILITIES[task.agent].chat
}

/** 手机上显示的卡片：进行中的终端执行方，等你处理的排在前面。 */
export function mobileDelegationCards(tasks: readonly MobileDelegationTask[]): MobileDelegationTask[] {
  return tasks.filter((task) => !task.dismissed && !finished(task.status) && runsInTerminal(task))
    .sort((left, right) => Number(right.status === 'waiting') - Number(left.status === 'waiting') || right.updatedAt - left.updatedAt)
}

/** 卡片上可直接答复的审批：只给终端执行方。 */
export function cardApproval(task: MobileDelegationTask): MobileDelegationTask['pendingApproval'] | null {
  return task.status === 'waiting' && task.pendingApproval && runsInTerminal(task) ? task.pendingApproval : null
}

const pathKey = (path: string) => {
  const value = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value
}

/** 网关只允许接管项目根目录下的 Agent 终端：执行目录正好是手机上的某个项目时才能在手机上打开。 */
export function workerProject(task: Pick<MobileDelegationTask, 'workerTargetId' | 'cwd'>, projects: readonly Project[]): Project | null {
  const key = pathKey(task.cwd)
  return projects.find((project) => project.targetId === task.workerTargetId && pathKey(project.path) === key) ?? null
}

export function taskTitle(task: Pick<MobileDelegationTask, 'prompt' | 'title'>): string {
  return task.title?.trim() || task.prompt.trim().split('\n')[0]?.slice(0, 80) || ''
}

type DelegationState = { tasks: Record<string, MobileDelegationTask[]> }

export const useDelegations = create<DelegationState>(() => ({ tasks: {} }))

/** 读取当前电脑的派发任务；旧版电脑没有该入口时按无任务处理。 */
export async function loadDelegations(connection: Connection): Promise<void> {
  try {
    const value = await getGateway().rpc<unknown>(connection, 'delegation.list')
    const tasks = Array.isArray(value) ? value.flatMap((item) => parseDelegationTask(item) ?? []) : []
    useDelegations.setState((state) => ({ tasks: { ...state.tasks, [connection.id]: tasks } }))
  } catch {
    useDelegations.setState((state) => ({ tasks: { ...state.tasks, [connection.id]: [] } }))
  }
}

/** 电脑推送的 delegation.changed：按 id 替换，较旧的更新不覆盖较新的。 */
export function receiveDelegation(desktopId: string, payload: unknown): void {
  const task = isRecord(payload) ? parseDelegationTask(payload.task) : null
  if (!task) return
  useDelegations.setState((state) => {
    const current = state.tasks[desktopId] ?? []
    const previous = current.find((item) => item.id === task.id)
    if (previous && previous.updatedAt > task.updatedAt) return state
    return { tasks: { ...state.tasks, [desktopId]: [task, ...current.filter((item) => item.id !== task.id)] } }
  })
}

export async function decideDelegation(connection: Connection, task: MobileDelegationTask, decision: 'accept' | 'decline'): Promise<void> {
  const pending = task.pendingApproval
  if (!pending) return
  await getGateway().rpc<unknown>(connection, 'delegation.decide',
    { targetId: task.workerTargetId, id: task.id, requestId: String(pending.requestId), decision })
}
