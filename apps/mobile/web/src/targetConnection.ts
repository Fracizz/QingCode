import { t } from '@qn/codex-client'
import type { AppState } from './store'
import type { TargetState } from './types'

type DisplayTargetState = TargetState | 'unknown'

export const targetStateLabel: Record<DisplayTargetState, string> = {
  unknown: t('状态未知'),
  idle: t('未连接'),
  connecting: t('连接中…'),
  deploying: t('部署中…'),
  ready: t('就绪'),
  error: t('连接失败'),
}

export const targetStateTone = {
  unknown: 'muted',
  idle: 'muted',
  connecting: 'warn',
  deploying: 'warn',
  ready: 'ok',
  error: 'danger',
} as const satisfies Record<DisplayTargetState, string>

export function displayTargetState(online: boolean, state: TargetState | undefined): DisplayTargetState {
  return (online ? state : undefined) ?? 'unknown'
}

export function gatewayAvailable(app: Pick<AppState, 'eventsConnected' | 'activeId' | 'needsRepair'>): boolean {
  return app.eventsConnected && !!app.activeId && !app.needsRepair[app.activeId]
}
