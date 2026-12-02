import type { AgentKind, ScheduleAccessMode } from '@qn/protocol'
import type { ThreadStartParams } from '../../../../vendor/codex-protocol/ts/v2/ThreadStartParams'
import type { TurnStartParams } from '../../../../vendor/codex-protocol/ts/v2/TurnStartParams'

type CodexAccess = Required<Pick<TurnStartParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandboxPolicy'>>

/**
 * 定时运行的 Codex 权限。档位与对话一致：
 * - default 只读沙箱 + 逐次审批，审批出现时运行记为「等待你处理」；
 * - auto 工作区可写 + 官方审查子代理（approvalsReviewer=auto_review）代为审批；
 * - fullAccess 关闭沙箱与审批。
 */
export function codexScheduleAccess(mode: ScheduleAccessMode): CodexAccess {
  if (mode === 'fullAccess') {
    return { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } }
  }
  if (mode === 'auto') {
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    }
  }
  return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
}

/** thread/start 用的等价档位；沙箱名与 turn/start 的策略类型不同，需要单独映射。 */
export function codexThreadSandbox(mode: ScheduleAccessMode): NonNullable<ThreadStartParams['sandbox']> {
  return mode === 'fullAccess' ? 'danger-full-access' : mode === 'auto' ? 'workspace-write' : 'read-only'
}

/** thread/start 返回的沙箱类型，用于确认目标机确实应用了所选档位。 */
export function codexSandboxType(mode: ScheduleAccessMode): string {
  return mode === 'fullAccess' ? 'dangerFullAccess' : mode === 'auto' ? 'workspaceWrite' : 'readOnly'
}

/** Claude 官方 permissionMode；default 表示按 Claude 自身配置，需要时通过审批请求询问用户。 */
export function claudePermissionMode(mode: ScheduleAccessMode): 'default' | 'auto' | 'bypassPermissions' | 'plan' {
  return mode === 'fullAccess' ? 'bypassPermissions' : mode === 'auto' ? 'auto' : mode === 'plan' ? 'plan' : 'default'
}

/** 一次定时 turn/start 的 Agent 专属参数。pi 按自身配置执行，没有可传的档位。 */
export function scheduleTurnAccess(agent: AgentKind, mode: ScheduleAccessMode): Record<string, unknown> {
  if (agent === 'codex') return { ...codexScheduleAccess(mode) }
  if (agent === 'claude') return { claudePermissionMode: claudePermissionMode(mode) }
  return {}
}
