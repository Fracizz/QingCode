import { describe, expect, it } from 'vitest'
import { defaultScheduleAccess, scheduleAccessModes, type ScheduleAccessMode } from '@qn/protocol'
import { claudePermissionMode, codexSandboxType, codexThreadSandbox, scheduleTurnAccess } from './access'

const CODEX_MODES: ScheduleAccessMode[] = ['default', 'auto', 'fullAccess']
const CLAUDE_MODES: ScheduleAccessMode[] = ['default', 'auto', 'fullAccess', 'plan']

describe('定时任务权限档位', () => {
  it('Codex 三档映射到官方沙箱与审批参数', () => {
    expect(scheduleTurnAccess('codex', 'default')).toEqual({
      approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    expect(scheduleTurnAccess('codex', 'auto')).toMatchObject({
      approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
    })
    expect(scheduleTurnAccess('codex', 'fullAccess')).toEqual({
      approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' },
    })
    expect(CODEX_MODES.map(codexThreadSandbox)).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(CODEX_MODES.map(codexSandboxType)).toEqual(['readOnly', 'workspaceWrite', 'dangerFullAccess'])
  })

  it('Claude 用官方 permissionMode，pi 没有档位', () => {
    expect(CLAUDE_MODES.map(claudePermissionMode))
      .toEqual(['default', 'auto', 'bypassPermissions', 'plan'])
    expect(scheduleTurnAccess('claude', 'plan')).toEqual({ claudePermissionMode: 'plan' })
    expect(scheduleTurnAccess('pi', 'default')).toEqual({})
    expect(scheduleAccessModes('pi')).toEqual([])
  })

  it('默认档位保持各 Agent 原有的定时运行行为', () => {
    expect(defaultScheduleAccess('codex')).toBe('default')
    expect(defaultScheduleAccess('claude')).toBe('plan')
    expect(scheduleAccessModes('codex')).toEqual(['default', 'auto', 'fullAccess'])
    expect(scheduleAccessModes('claude')).toEqual(['plan', 'default', 'auto', 'fullAccess'])
  })
})
