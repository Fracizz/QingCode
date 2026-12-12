import { describe, expect, it } from 'vitest'
import { checkRpcWhitelist, forwardRpcParams, mobileAgentsFromSettings, mobileDelegationList, mobileEventFromRouter } from './gatewayPolicy'

it('向手机同步远程目标启用状态，切换状态由电脑处理', () => {
  const payload = { id: 'remote', enabled: false }
  expect(mobileEventFromRouter('target.enabled', payload)).toEqual({ name: 'target.enabled', payload })
  expect(checkRpcWhitelist('target.setEnabled', payload)).toMatchObject({ ok: false, code: 'forbidden' })
})

it('手机可以按目标读取 ccusage 报表，导入和移除仅限桌面', () => {
  const params = { targetId: 'remote', agent: 'pi', text: '{}', preferLive: true, refresh: true, configDir: '/other', timeZone: 'Asia/Shanghai' }
  expect(checkRpcWhitelist('usageReports.list', params).ok).toBe(true)
  expect(forwardRpcParams({ params }, 'usageReports.list')).toEqual({ targetId: 'remote', preferLive: true, agent: 'pi', refresh: true, timeZone: 'Asia/Shanghai' })
  expect(checkRpcWhitelist('usageReports.read', params).ok).toBe(false)
  expect(checkRpcWhitelist('usageReports.import', params).ok).toBe(false)
  expect(checkRpcWhitelist('usageReports.remove', params).ok).toBe(false)
})

it('手机只能为指定目标一键安装 ccusage，工具和下载来源不由手机指定', () => {
  const params = { targetId: 'remote', id: 'other', tool: 'rg', info: { platform: 'linux-x64' }, url: 'https://evil.example/x' }
  expect(checkRpcWhitelist('plugins.installCcusage', params).ok).toBe(true)
  expect(forwardRpcParams({ params }, 'plugins.installCcusage')).toEqual({ id: 'remote' })
  expect(checkRpcWhitelist('plugins.installCcusage', {}).ok).toBe(false)
  for (const method of ['plugins.install', 'plugins.remove', 'plugins.import']) expect(checkRpcWhitelist(method, params).ok).toBe(false)
})

it('手机可查询 pi 技能列表，并只转发工作目录', () => {
  const request = (params: object) => ({
    targetId: 'local', agent: 'pi', msg: { id: 's', method: 'skills/list', params },
  })
  const source = request({ cwds: ['/project'], forceReload: true })
  expect(checkRpcWhitelist('codex.send', source).ok).toBe(true)
  expect(forwardRpcParams({ params: source }, 'codex.send')).toEqual(request({ cwds: ['/project'] }))
})

it('手机对话目标与代码评审只转给 Codex，目标写入需声明用户来源', () => {
  const check = (agent: string, method: string, params?: object) =>
    checkRpcWhitelist('codex.send', { targetId: 'local', agent, msg: { id: 't', method, params } })
  expect(check('codex', 'thread/goal/get', { threadId: 't' }).ok).toBe(true)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', objective: '跑完实现', tokenBudget: 5000 }).ok).toBe(true)
  expect(check('codex', 'thread/goal/clear', { threadId: 't', origin: 'automatic' }).ok).toBe(false)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', status: 'complete' }).ok).toBe(false)
  expect(check('claude', 'thread/goal/get', { threadId: 't' }).ok).toBe(false)
  expect(check('pi', 'review/start', { threadId: 't', target: { type: 'uncommittedChanges' } }).ok).toBe(false)
  expect(check('codex', 'review/start', { threadId: 't', target: { type: 'baseBranch', branch: 'main' } }).ok).toBe(true)
  expect(check('codex', 'review/start', { threadId: 't', target: { type: 'baseBranch', branch: 'main', cwd: '/elsewhere' } }).ok).toBe(false)
})

it('手机 Claude 额度读取只转发缓存或详情模式', () => {
  const request = (agent: string, params: unknown) => ({
    targetId: 'local', agent, msg: { id: 'q', method: 'qingcode/claude/quota/read', params },
  })
  const source = request('claude', { mode: 'detail', configDir: '/somewhere' })
  expect(checkRpcWhitelist('codex.send', source).ok).toBe(true)
  expect(forwardRpcParams({ params: source }, 'codex.send')).toEqual(request('claude', { mode: 'detail' }))
  expect(checkRpcWhitelist('codex.send', request('claude', { mode: 'cache' })).ok).toBe(true)
  expect(checkRpcWhitelist('codex.send', request('claude', { mode: 'manual' })).ok).toBe(false)
  expect(checkRpcWhitelist('codex.send', request('codex', { mode: 'cache' })).ok).toBe(false)
  expect(checkRpcWhitelist('codex.send', request('pi', { mode: 'cache' })).ok).toBe(false)
})

describe('手机 Agent 设置下发', () => {
  it('下发保存过的对话模式，不下发路径', async () => {
    const { mobileAgentsFromSettings } = await import('./gatewayPolicy')
    const result = mobileAgentsFromSettings({ agents: { local: {
      claude: { enabled: true, path: '/opt/claude', conversationMode: 'terminal', terminalView: 'chat' },
      codex: { enabled: true, conversationMode: 'chat' },
    } } })
    expect(result.agents.local?.claude).toMatchObject({ enabled: true, conversationMode: 'terminal', terminalView: 'chat' })
    expect(result.agents.local?.claude).not.toHaveProperty('path')
    expect(result.agents.local?.codex).toEqual({ enabled: true, conversationMode: 'chat' })
    expect(result.agents.local?.pi).toBeUndefined()
  })

  it('只下发电脑自定义键的名称、文本与回车设置', () => {
    const result = mobileAgentsFromSettings({ agents: {}, terminalShortcuts: {
      keys: [
        { id: 'a', name: '压缩', text: '/compact', enter: true, shortcut: 'Ctrl+Alt+1' },
        { id: 'b', name: 'x', text: 'a\nb', enter: false, shortcut: 'F2' },
        { id: 'c', name: '', text: 'ls' },
      ],
      hidden: ['a'], collapsed: true,
    } })
    expect(result.terminalKeys).toEqual([
      { name: '压缩', text: '/compact', enter: true },
      { name: '', text: 'ls', enter: true },
    ])
    expect(JSON.stringify(result)).not.toContain('Ctrl+Alt+1')
    expect(JSON.stringify(result)).not.toContain('hidden')
    expect('terminalKeys' in mobileAgentsFromSettings({ agents: {}, terminalShortcuts: { keys: [], hidden: [], collapsed: false } })).toBe(false)
  })
})

it('手机可读派发任务并答复单次审批，参数只转发 decide 所需字段', () => {
  expect(checkRpcWhitelist('delegation.list', undefined).ok).toBe(true)
  expect(forwardRpcParams({ params: { anything: 1 } }, 'delegation.list')).toBeUndefined()
  const params = { targetId: 'ssh1', id: 't1', requestId: '7', decision: 'accept', extra: 'x' }
  expect(checkRpcWhitelist('delegation.decide', params).ok).toBe(true)
  expect(forwardRpcParams({ params }, 'delegation.decide')).toEqual({ targetId: 'ssh1', id: 't1', requestId: '7', decision: 'accept' })
  for (const patch of [{ decision: 'acceptForSession' }, { requestId: 7 }, { id: '' }]) {
    expect(checkRpcWhitelist('delegation.decide', { ...params, ...patch })).toMatchObject({ ok: false, code: 'invalid_params' })
  }
  for (const method of ['delegation.start', 'delegation.stop', 'delegation.apply', 'delegation.saveSettings']) {
    expect(checkRpcWhitelist(method, params)).toMatchObject({ ok: false, code: 'forbidden' })
  }
  const task = { id: 't1', status: 'waiting' }
  expect(mobileEventFromRouter('delegation.changed', { task })).toEqual({ name: 'delegation.changed', payload: { task: { ...task, title: '' } } })
})

describe('派发任务给手机只带卡片字段', () => {
  const full = {
    id: 't1', agent: 'claude', cwd: '/repo', status: 'waiting', updatedAt: 2, workerTargetId: 'ssh1', termId: 'term-1',
    activity: '运行 Bash', pendingApproval: { requestId: 'r1', kind: 'command', summary: 'Bash: ls' },
    prompt: '修复登录\n附带的密钥说明', result: '已完成', error: 'x', originThreadId: 'o1', worktree: { path: '/w', branch: 'qn/t1', base: 'abc' },
  }

  it('事件与列表都去掉原文、结果和发起会话，标题取原文第一行', () => {
    const event = mobileEventFromRouter('delegation.changed', { task: full })
    expect(event?.payload).toEqual({ task: {
      id: 't1', agent: 'claude', cwd: '/repo', status: 'waiting', updatedAt: 2, workerTargetId: 'ssh1', termId: 'term-1',
      activity: '运行 Bash', pendingApproval: full.pendingApproval, title: '修复登录',
    } })
    expect(mobileDelegationList([full, { ...full, id: 't2', status: 'completed' }, 'bad'])).toEqual([(event?.payload as { task: unknown }).task])
  })

  it('有任务名时用任务名并限长', () => {
    const [task] = mobileDelegationList([{ ...full, title: 'a'.repeat(100) }])
    expect(task?.title).toBe('a'.repeat(80))
    expect(mobileEventFromRouter('delegation.changed', { task: 'bad' })).toBeNull()
  })
})
