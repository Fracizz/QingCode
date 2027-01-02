import { describe, expect, it } from 'vitest'
import {
  CLAUDE_HOOK_EVENTS,
  ClaudeHookTracker,
  claudeHookPlan,
  claudeHookSettings,
  claudeVersionReaches,
  isClaudeHookEvent,
  isTerminalReply,
  claudeHookCwd,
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

describe('后台任务', () => {
  it('只取 Stop 的任务 id 和 PostToolUse 转入后台的命令 id，旧版没有字段时与空列表区分', () => {
    const stop = (background_tasks?: unknown) => parseClaudeHookBody('Stop', JSON.stringify({ session_id: 's', background_tasks }), true)
    expect(stop([{ id: 'b1', type: 'shell', status: 'running', description: 'secret', command: 'secret' }, { type: 'shell' }, null]))
      .toEqual({ name: 'Stop', sessionId: 's', backgroundTasks: ['b1'], backgroundCommands: ['b1'] })
    expect(stop([{ id: 'a1', type: 'subagent' }, { id: 'w1', type: 'workflow' }, { id: 't1', type: 'MCP task' }]))
      .toEqual({ name: 'Stop', sessionId: 's', backgroundTasks: ['a1', 'w1', 't1'] })
    expect(stop([]).backgroundTasks).toEqual([])
    expect(stop()).not.toHaveProperty('backgroundTasks')
    const tool = (tool_response: unknown) => parseClaudeHookBody('PostToolUse', JSON.stringify({ tool_name: 'Bash', tool_response }), true)
    expect(tool({ stdout: '', backgroundTaskId: 'b2' }).backgroundTask).toBe('b2')
    expect(tool('backgroundTaskId')).not.toHaveProperty('backgroundTask')
  })

  it('发布 Artifact 后的常驻监听不算后台任务，其他监视任务照常计入', () => {
    const watch = { id: 'sqv8tk8p6', type: 'monitor', status: 'running', description: 'live updates for artifact https://claude.ai/artifact/x (watch requested)' }
    const stop = (...background_tasks: unknown[]) => parseClaudeHookBody('Stop', JSON.stringify({ session_id: 's', background_tasks }), true)
    const t = new ClaudeHookTracker()
    t.event(ev('UserPromptSubmit'))
    t.event(stop(watch))
    expect(t.awaitingTasks).toBe(false)
    expect(t.resolve('idle')).toEqual({ state: 'done' })
    expect(stop(
      watch,
      { id: 'm1', type: 'monitor', status: 'running', description: 'deploy log' },
      { id: 'm2', type: 'monitor', status: 'running', description: watch.description, command: 'tail -f log' },
      { id: 'm3', type: 'monitor', status: 'running', description: watch.description, server: 'ci', tool: 'watch' },
      { id: 'b1', type: 'shell', status: 'running', description: watch.description },
    ).backgroundTasks).toEqual(['m1', 'm2', 'm3', 'b1'])
  })

  it('以 Stop 的列表为准，中断时保留已记下的命令，换会话或退出后清空', () => {
    const t = new ClaudeHookTracker()
    t.event(ev('UserPromptSubmit'))
    t.event(ev('PostToolUse', { toolName: 'Bash', backgroundTask: 'b1' }))
    expect(t.resolve('working')).toEqual({ state: 'working' })
    t.input('\x1b')
    expect(t.resolve('idle')).toEqual({ state: 'idle', backgroundTasks: 1, backgroundCommands: 1 })
    t.event(ev('UserPromptSubmit'))
    expect(t.awaitingTasks).toBe(false)
    t.event(ev('Stop', { backgroundTasks: ['b2', 'b3'], backgroundCommands: ['b3'] }))
    expect(t.resolve('idle')).toEqual({ state: 'done', backgroundTasks: 2, backgroundCommands: 1 })
    // 被后台任务唤醒时仍显示运行中
    expect(t.resolve('working')).toEqual({ state: 'working' })
    expect(t.endTasks(new Set(['b1']))).toBe(false)
    expect(t.endTasks(new Set(['b2']))).toBe(true)
    // 任务结束唤醒 CLI 但还没有新的 Stop
    expect(t.resolve('idle')).toEqual({ state: 'done', backgroundTasks: 1, backgroundCommands: 1, repeat: true })
    expect(t.event(ev('Stop', { backgroundTasks: [] }))).toBe(true)
    expect(t.resolve('idle')).toEqual({ state: 'done' })
    t.event(ev('Stop', { backgroundTasks: ['b4'] }))
    t.event(ev('SessionEnd', { reason: 'clear' }))
    expect(t.resolve('idle')).toEqual({ state: 'idle' })
  })
})

describe('按 CLI 版本登记', () => {
  it('版本比较按数字逐段，未知返回 null', () => {
    expect(claudeVersionReaches('2.1.139', '2.1.139')).toBe(true)
    expect(claudeVersionReaches('2.1.337', '2.1.139')).toBe(true)
    expect(claudeVersionReaches('2.1.99', '2.1.139')).toBe(false)
    expect(claudeVersionReaches(undefined, '2.1.139')).toBeNull()
  })

  it('版本未知维持原有 HTTP 事件且不登记 SessionStart；已知时按版本过滤', () => {
    expect(claudeHookPlan(undefined, true)).toEqual({ events: CLAUDE_HOOK_EVENTS.filter((name) => name !== 'MessageDisplay'), sessionStart: false })
    expect(claudeHookPlan('2.1.151', true).events).not.toContain('MessageDisplay')
    expect(claudeHookPlan('2.1.152', true).events).toContain('MessageDisplay')
    expect(claudeHookPlan('2.1.337', true)).toEqual({ events: [...CLAUDE_HOOK_EVENTS], sessionStart: true })
    expect(claudeHookPlan('2.1.337', false).sessionStart).toBe(false)
    const old = claudeHookPlan('2.1.70', true)
    expect(old.sessionStart).toBe(false)
    expect(old.events).toContain('Elicitation')
    expect(old.events).not.toContain('StopFailure')
  })

  it('SessionStart 以 command Hook 登记，事件名可被回环服务接收', () => {
    const hook = { type: 'command' as const, command: '/usr/bin/node', args: ['/tmp/s.cjs'], timeout: 5 }
    const settings = claudeHookSettings(1, { events: ['Stop'], sessionStart: hook })
    expect(settings.hooks).toEqual({ SessionStart: [{ hooks: [hook] }], Stop: [expect.anything()] })
    expect(isClaudeHookEvent('SessionStart')).toBe(true)
  })
})

describe('请求体解析', () => {
  it('只有主会话 Hook 可报告会话文件路径', () => {
    const body = { session_id: 's', transcript_path: '/home/me/.claude/projects/-work/s.jsonl' }
    expect(parseClaudeHookBody('Stop', JSON.stringify(body), true).transcriptPath).toBe(body.transcript_path)
    expect(parseClaudeHookBody('Stop', JSON.stringify({ ...body, agent_id: 'child' }), true).transcriptPath).toBeUndefined()
  })

  it('只有完整的主会话 Hook 可报告顶层 effort.level', () => {
    const body = JSON.stringify({ session_id: 's', effort: { level: 'xhigh' }, tool_input: { effort: { level: 'max' } } })
    expect(parseClaudeHookBody('PreToolUse', body, true)).toEqual({ name: 'PreToolUse', sessionId: 's', effort: 'xhigh' })
    expect(parseClaudeHookBody('PreToolUse', body, false).effort).toBeUndefined()
    for (const value of [
      { effort: { level: 'unknown' } }, { effort: 'high' }, { effort: { level: 42 } },
      { agent_id: 'child', effort: { level: 'max' } }, { tool_input: { effort: { level: 'low' } } },
    ]) expect(parseClaudeHookBody('Stop', JSON.stringify(value), true).effort).toBeUndefined()
  })

  it('完整 JSON 只取需要的字段', () => {
    const body = JSON.stringify({ session_id: 's', prompt: 'secret', tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' })
    expect(parseClaudeHookBody('PreToolUse', body, true)).toEqual({ name: 'PreToolUse', toolName: 'Bash', agentId: 'a1', sessionId: 's' })
  })

  it('截断时只在 tool_input 之前查找，不把参数里的同名文字当字段', () => {
    const body = '{"session_id":"s","hook_event_name":"PostToolUse","tool_name":"Read","tool_input":{"file_path":"x","text":"\\"agent_id\\":\\"fake\\""'
    expect(parseClaudeHookBody('PostToolUse', body, false)).toEqual({ name: 'PostToolUse', toolName: 'Read', sessionId: 's' })
  })

  it('取出 cwd：完整 JSON 与截断时的转义路径', () => {
    const body = JSON.stringify({ session_id: 's', cwd: 'D:\\code\\nem-panel', prompt: 'p' })
    expect(parseClaudeHookBody('UserPromptSubmit', body, true)).toMatchObject({ cwd: 'D:\\code\\nem-panel' })
    const cut = '{"session_id":"s","cwd":"D:\\\\code\\\\a \\"b\\"","tool_name":"Read","tool_input":{"cwd":"/fake"'
    expect(parseClaudeHookBody('PostToolUse', cut, false)).toMatchObject({ cwd: 'D:\\code\\a "b"' })
    expect(parseClaudeHookBody('PostToolUse', '{"tool_input":{"cwd":"/fake"', false).cwd).toBeUndefined()
  })

  it('只采纳主会话层面事件里的绝对目录', () => {
    expect(claudeHookCwd({ name: 'UserPromptSubmit', cwd: '/work/a' }, 'linux')).toBe('/work/a')
    expect(claudeHookCwd({ name: 'Stop', cwd: 'D:\\code\\a' }, 'win32')).toBe('D:\\code\\a')
    expect(claudeHookCwd({ name: 'PreToolUse', cwd: '/work/a' }, 'linux')).toBeUndefined()
    expect(claudeHookCwd({ name: 'Stop', agentId: 'x', cwd: '/work/a' }, 'linux')).toBeUndefined()
    expect(claudeHookCwd({ name: 'Stop', cwd: 'rel/a' }, 'linux')).toBeUndefined()
    expect(claudeHookCwd({ name: 'Stop', cwd: '/a\nb' }, 'linux')).toBeUndefined()
  })

  it('Notification 与 SessionStart 的类型字段', () => {
    expect(parseClaudeHookBody('Notification', '{"notification_type":"permission_prompt","message":"m"}', true))
      .toEqual({ name: 'Notification', notificationType: 'permission_prompt' })
    expect(parseClaudeHookBody('SessionEnd', '{"reason":"clear"}', true)).toEqual({ name: 'SessionEnd', reason: 'clear' })
    expect(parseClaudeHookBody('SessionStart', '{"session_id":"s2","source":"clear","model":"m"}', true))
      .toEqual({ name: 'SessionStart', source: 'clear', sessionId: 's2', model: 'm' })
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

  it('完成并停下后执行 /effort 等本地命令：回到完成时标为重复，下一次 Stop 才是新结果', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    expect(hooks.resolve('working')).toEqual({ state: 'working' })
    expect(hooks.resolve('idle')).toEqual({ state: 'done' })
    expect(hooks.resolve('working')).toEqual({ state: 'working' })
    expect(hooks.resolve('idle')).toEqual({ state: 'done', repeat: true })
    // 后台任务唤醒的一轮没有工具调用，标题先停下、Stop 后到，也要当成新结果。
    expect(hooks.event(ev('Stop'))).toBe(true)
    expect(hooks.resolve('idle')).toEqual({ state: 'done' })
  })

  it('/clear 结束会话后回到空闲', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('Stop'))
    hooks.event(ev('SessionEnd', { reason: 'clear' }))
    expect(hooks.resolve(null)).toEqual({ state: 'idle' })
  })

  it('SessionStart 回到空闲，压缩时不改状态', () => {
    const hooks = new ClaudeHookTracker()
    hooks.event(ev('UserPromptSubmit'))
    hooks.event(ev('SessionStart', { source: 'compact' }))
    expect(hooks.resolve(null)).toEqual({ state: 'working' })
    hooks.event(ev('SessionStart', { source: 'clear' }))
    expect(hooks.resolve(null)).toEqual({ state: 'idle' })
  })

  it('只从 StopFailure 读取错误类型，不带出工具错误内容', () => {
    const parse = (name: 'StopFailure' | 'PostToolUseFailure', error: string) =>
      parseClaudeHookBody(name, JSON.stringify({ session_id: 's', error }), true).error
    expect(parse('StopFailure', 'rate_limit')).toBe('rate_limit')
    expect(parse('StopFailure', 'API Error: 429')).toBeUndefined()
    expect(parse('PostToolUseFailure', 'secret')).toBeUndefined()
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
    // DECRPM、SGR 鼠标和 DCS 应答同样由 xterm 自动发出，不算用户接管。
    expect(isTerminalReply('\x1b[?2026;2$y')).toBe(true)
    expect(isTerminalReply('\x1b[<0;10;5M\x1b[<0;10;5m')).toBe(true)
    expect(isTerminalReply('\x1bP>|xterm.js(6.0.0)\x1b\\')).toBe(true)
    expect(isTerminalReply('\x1b')).toBe(false)
    expect(isTerminalReply('\r')).toBe(false)
    expect(isTerminalReply('y')).toBe(false)
  })
})
