// 派发对话框记住上次配置：按发起项目保存执行方、Agent、模型、推理强度、访问档位、派发方式与工作区方式，
// 下次打开同一项目时恢复；执行方已不可用的选项在恢复时丢弃。只存本机 localStorage，不含任务正文和附图。
import type { AgentKind, ScheduleAccessMode } from '@qn/protocol'

export type DispatchMemory = {
  picks: { targetId: string; agent: AgentKind }[]
  models: Record<string, { model: string; effort: string; serviceTier?: string }>
  access: Record<string, ScheduleAccessMode>
  mode: 'worker' | 'worktree' | 'shared'
  route: 'arrange' | 'direct'
}

const PREFIX = 'qn.dispatch.last:'

function key(targetId: string, cwdKey: string): string {
  return `${PREFIX}${targetId}\u0000${cwdKey}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 解析存档；格式不对时整份丢弃，避免旧版本数据把对话框带进异常状态。 */
export function parseDispatchMemory(raw: string | null): DispatchMemory | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || !Array.isArray(value.picks) || !isRecord(value.models) || !isRecord(value.access)) return null
    if (value.mode !== 'worker' && value.mode !== 'worktree' && value.mode !== 'shared') return null
    if (value.route !== 'arrange' && value.route !== 'direct') return null
    const picks = value.picks.filter((pick): pick is DispatchMemory['picks'][number] =>
      isRecord(pick) && typeof pick.targetId === 'string' && typeof pick.agent === 'string')
    const models: DispatchMemory['models'] = {}
    for (const [name, item] of Object.entries(value.models)) {
      if (isRecord(item) && typeof item.model === 'string' && typeof item.effort === 'string') {
        models[name] = { model: item.model, effort: item.effort, ...(typeof item.serviceTier === 'string' && item.serviceTier ? { serviceTier: item.serviceTier } : {}) }
      }
    }
    const access: DispatchMemory['access'] = {}
    for (const [name, item] of Object.entries(value.access)) if (typeof item === 'string') access[name] = item as ScheduleAccessMode
    return { picks, models, access, mode: value.mode, route: value.route }
  } catch {
    return null
  }
}

export function loadDispatchMemory(targetId: string, cwdKey: string): DispatchMemory | null {
  try {
    return parseDispatchMemory(localStorage.getItem(key(targetId, cwdKey)))
  } catch {
    return null
  }
}

export function saveDispatchMemory(targetId: string, cwdKey: string, memory: DispatchMemory): void {
  try {
    localStorage.setItem(key(targetId, cwdKey), JSON.stringify(memory))
  } catch {
    // 存储不可用时只是下次不恢复，不影响派发。
  }
}
