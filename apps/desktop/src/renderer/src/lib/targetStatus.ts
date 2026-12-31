import type { ServerResult } from '@qn/protocol'
import { AGENTS, agentLabel } from './agents'
import { hostComputerName } from './webWorkbench'
import { t, translateMessage } from '@qn/codex-client'
import type { Target, TargetState, TargetStateEvent } from '../../../shared/backendApi'

// 目标连接状态的展示语义：侧栏切换器、标题栏面包屑、状态栏共用，保证颜色与文案一致。

export const targetDotClass: Record<TargetState, string> = {
  idle: 'border border-qn-muted',
  connecting: 'bg-qn-warn animate-pulse',
  deploying: 'bg-qn-warn animate-pulse',
  ready: 'bg-qn-ok',
  error: 'bg-qn-danger',
}

export const targetStateLabel: Record<TargetState, string> = {
  idle: t('未连接'),
  connecting: t('连接中'),
  deploying: t('部署中'),
  ready: t('已就绪'),
  error: t('连接失败'),
}

export function isTargetBusy(state: TargetState): boolean {
  return state === 'connecting' || state === 'deploying'
}

export function isTargetActive(state: TargetState): boolean {
  return state === 'ready' || isTargetBusy(state)
}

export function canShowServerUpdate(target: Target, status?: TargetStateEvent): boolean {
  return target.kind !== 'direct' && (status?.state === 'ready' || status?.state === 'error')
}

export function isServerUpdatePending(status?: TargetStateEvent): boolean {
  return status?.state === 'ready' && status.serverUpToDate === false
}

export function serverUpdateSummary(info?: ServerResult<'ping'>): string {
  const agents = info?.sessionAgents
  if (!info?.sessionVersion || !Array.isArray(agents) || !agents.length) return t('有可用更新')

  const summary = AGENTS.every((agent) => agents.includes(agent))
    ? t('新对话已使用新版')
    : t('{agents} 的新对话已使用新版', { agents: agents.map((agent) => agentLabel(agent)).join(', ') })
  const { previousTurns: tasks, previousTerminals: terminals } = info
  const parts = [summary]
  if (tasks) parts.push(t('旧版仍有 {tasks} 个任务在运行', { tasks }))
  if (terminals) parts.push(t('旧版仍有 {terminals} 个终端打开', { terminals }))
  return parts.join(' · ')
}

/** 目标切换器的搜索：名称、主机、用户名任一包含关键字即可，忽略大小写。 */
export function matchTarget(
  target: { name: string; kind: string; host?: string; username?: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  // 本机目标名随语言显示，搜索按看到的名称匹配。
  const name = target.kind === 'local' ? hostComputerName(translateMessage(target.name)) : target.name
  return [name, target.host ?? '', target.username ?? '']
    .some((field) => field.toLowerCase().includes(q))
}
