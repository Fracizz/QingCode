import { describe, expect, it } from 'vitest'
import {
  CLAUDE_HOOK_EVENTS,
  ClaudeHookTracker,
  claudeHookSettings,
  isTerminalReply,
  parseClaudeHookBody,
  type ClaudeHookEvent,
} from './claudeHookStatus'

const ev = (name: ClaudeHookEvent['name'], extra: Omit<ClaudeHookEvent, 'name'> = {}): ClaudeHookEvent => ({ name, ...extra })

describe('Hook 设置', () => {
  it('每个事件都 POST 到本机端口，令牌经环境变量填进请求头，工具事件匹配全部工具', () => {
    const settings = claudeHookSettings(43210)
    expect(Object.keys(settings.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    expect(settings.hooks.PreToolUse).toEqual([{
      matcher: '*',
      hooks: [{
        type: 'http',
        url: 'http://127.0.0.1:43210/claude/PreToolUse',
        timeout: 3,
        headers: { 'X-QingCode-Hook': '$QINGCODE_HOOK_TOKEN' },
        allowedEnvVars: ['QINGCODE_HOOK_TOKEN'],
      }],
    }])
    expect(settings.hooks.Stop?.[0]).not.toHaveProperty('matcher')
    // 设置里不含令牌本身
    expect(JSON.stringify(settings)).not.toMatch(/[0-9a-f]{32}/)
  })
})

describe('请求体解析', () => {
  it('完整 JSON 只取需要的字段', () => {
    const body = JSON.stringify({ session_id: 's', prompt: 'secret', tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' })
    expect(parseClaudeHookBody('PreToolUse', body, true)).toEqual({ name: 'PreToolUse', toolName: 'Bash', agentId: 'a1', sessionId: 's' })
  })

  it('截断时只在 tool_input 之前查找，不把参数里的同名文字当字段', () => {
    const body = '{"session_id":"s","hook_event_name":"PostToolUse","tool_name":"Read","tool_input":{"file_path":"x","text":"\\"agent_id\\":\\"fake\\""'
    expect(parseClaudeHookBody('PostToolUse', body, false)).toEqual({ name: 'PostToolUse', toolName: 'Read', sessionId: 's' })
  })

  it('Notification 与 SessionStart 的类型字段', () => {
    expect(parseClaudeHookBody('Notification', '{"notification_type":"permission_prompt","message":"m"}', true))
      .toEqual({ name: 'Notification', notificationType: 'permission_prompt' })
    expect(parseClaudeHookBody('SessionEnd', '{"reason":"clear"}', true)).toEqual({ name: 'SessionEnd', reason: 'clear' })
  })
})

describe('Hook 状态', () => {
  it('没收到 Hook 时不给结论，退回其他来源', () => {
    expect(new ClaudeHookTracker().resolve('working')).toBeNull()
  })

  it('提交、工具、提问、审批与结束依次对应运行中、等待与完成', () => {
    const hooks = new ClaudeHookTracker()
    expect(hooks.event(ev('UserPromptSubmit'))).toBe(true)
    expect(hooks.resolve(null)).toEqual({ state: 'working' })
    hooks.event(ev('PreToolUse', { toolName: 'AskUserQuestion' }))
    expect(hooks.resolve(null)).toEqual({ state: 'blocked', kind: 'question' })
    hooks.event(ev('PostToolUse', { toolName: 'AskUserQuestion' }))
    expect(hooks.resolve(null)).toEqual({ state: 'working' })
    hooks.event(ev('PermissionRequest', { toolName: 'Bash' }))
    expect(hooks.resolve(null)).toEqual({ state: 'blocked', kind: 'permission' })
    hooks.event(ev('Stop'))
    expect(hooks.resolve(null)).toEqual({ state: 'done' })
    // 状态未变时不触发刷新
    expect(hooks.event(ev('Stop'))).toBe(false)
  })

  it('后台子 Agent 的工具调用不会把已完成改回运行中，但它请求审批仍要提示', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    hooks.event(ev('PreToolUse', { toolName: 'Bash', agentId: 'sub' }))
    hooks.event(ev('PostToolUse', { toolName: 'Bash', agentId: 'sub' }))
    expect(hooks.resolve('idle')).toEqual({ state: 'done' })
    hooks.event(ev('PermissionRequest', { toolName: 'Edit', agentId: 'sub' }))
    expect(hooks.resolve('idle')).toEqual({ state: 'blocked', kind: 'permission' })
  })

  it('空闲时的 idle_prompt 通知不算等待；运行中的审批通知算', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    hooks.event(ev('Notification', { notificationType: 'idle_prompt' }))
    hooks.event(ev('Notification', { notificationType: 'permission_prompt' }))
    expect(hooks.resolve(null)).toEqual({ state: 'done' })
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Notification', { notificationType: 'permission_prompt' }))
    expect(hooks.resolve(null)).toEqual({ state: 'blocked', kind: 'permission' })
  })

  it('运行中按 Esc 且标题转为空闲视为中断；即使先补发了 PostToolUseFailure', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.input('\x1b')
    expect(hooks.resolve('working')).toEqual({ state: 'working' })
    hooks.event(ev('PostToolUseFailure', { toolName: 'Bash' }))
    expect(hooks.resolve('idle')).toEqual({ state: 'idle' })
    // 中断已落定：之后标题仍空闲也保持空闲
    expect(hooks.resolve('idle')).toEqual({ state: 'idle' })
  })

  it('没按中断键时标题空闲不改 Hook 状态', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    expect(hooks.resolve('idle')).toEqual({ state: 'working' })
  })

  it('审批对话框里回车后、工具运行期间标题转为工作即视为已回答', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('PermissionRequest', { toolName: 'Bash' }))
    hooks.input('\r')
    expect(hooks.resolve('idle')).toEqual({ state: 'blocked', kind: 'permission' })
    expect(hooks.resolve('working')).toEqual({ state: 'working' })
  })

  it('审批对话框里按 Esc 拒绝会结束这一轮', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('PermissionRequest', { toolName: 'Bash' }))
    hooks.input('\x1b')
    expect(hooks.resolve('idle')).toEqual({ state: 'idle' })
  })

  it('Hook 认为完成、标题却在工作（手动 /compact、后台任务唤醒）时显示运行中，结束后回到完成', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    expect(hooks.resolve('working')).toEqual({ state: 'working' })
    expect(hooks.resolve('idle')).toEqual({ state: 'done' })
  })

  it('/clear 结束会话后回到空闲', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    hooks.event(ev('SessionEnd', { reason: 'clear' }))
    expect(hooks.resolve(null)).toEqual({ state: 'idle' })
  })

  it('StopFailure 记为出错，reset 后不再给结论', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('StopFailure'))
    expect(hooks.resolve(null)).toEqual({ state: 'error' })
    hooks.reset()
    expect(hooks.resolve(null)).toBeNull()
  })
})

describe('终端自动应答', () => {
  it('查询应答、焦点与方向键是转义序列，普通按键不是', () => {
    expect(isTerminalReply('\x1b[12;40R')).toBe(true)
    expect(isTerminalReply('\x1b[?1;2c')).toBe(true)
    expect(isTerminalReply('\x1b[I')).toBe(true)
    expect(isTerminalReply('\x1b]11;rgb:0000/0000/0000\x1b\\')).toBe(true)
    expect(isTerminalReply('\x1b')).toBe(false)
    expect(isTerminalReply('\r')).toBe(false)
    expect(isTerminalReply('y')).toBe(false)
  })
})
