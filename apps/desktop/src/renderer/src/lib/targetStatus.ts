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

export function proxyRouteLabel(route: TargetStateEvent['proxyRoute']): string {
  if (route === 'fallback') return t('代理不可用，已回退到直连')
  if (route === 'socks5') return t('经 SOCKS5 代理')
  if (route === 'http') return t('经 HTTP CONNECT 代理')
  return ''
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
