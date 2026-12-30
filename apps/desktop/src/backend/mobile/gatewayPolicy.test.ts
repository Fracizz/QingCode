import { describe, expect, it } from 'vitest'
import { checkRpcWhitelist, injectAgentPath, forwardRpcParams, mobileAgentsFromSettings, mobileEventFromRouter } from './gatewayPolicy'

it('手机不能自行启用 SDK，只按电脑为目标保存的模式开启，未保存时默认使用 SDK', () => {
  const request = { method: 'codex.open', targetId: 'a', params: { agent: 'claude', claudeSdk: true } }
  const settings = { agents: { a: { claude: { terminalView: 'sdk' } } } }
  for (const terminalView of ['chat', 'terminal']) {
    const saved = { agents: { a: { claude: { terminalView } } } }
    expect(injectAgentPath(request, saved)).toEqual({ ...request, params: { agent: 'claude' } })
    expect(mobileAgentsFromSettings(saved).agents.a?.claude).toEqual({ enabled: true, terminalView })
  }
  expect(injectAgentPath({ ...request, params: { agent: 'claude' } }, {})).toEqual(request)
  expect(mobileAgentsFromSettings({ agents: { a: { claude: {} } } })).toMatchObject({
    claudeDefaultView: 'sdk', agents: { a: { claude: { terminalView: 'sdk', runtimeId: expect.any(String) } } },
  })
  expect(injectAgentPath({ ...request, params: { agent: 'claude' } }, settings)).toEqual(request)
  expect(mobileAgentsFromSettings(settings).agents.a?.claude).toMatchObject({ terminalView: 'sdk', runtimeId: expect.any(String) })
})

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

it('手机可查询 pi 技能列表并要求重新扫描，其他参数不转发', () => {
  const request = (params: object) => ({
    targetId: 'local', agent: 'pi', msg: { id: 's', method: 'skills/list', params },
  })
  const source = request({ cwds: ['/project'], forceReload: true, qingcodeTerminal: true })
  expect(checkRpcWhitelist('codex.send', source).ok).toBe(true)
  expect(forwardRpcParams({ params: source }, 'codex.send')).toEqual(request({ cwds: ['/project'], forceReload: true }))
})

it('手机对话目标只转给 Codex，目标写入需声明用户来源', () => {
  const check = (agent: string, method: string, params?: object) =>
    checkRpcWhitelist('codex.send', { targetId: 'local', agent, msg: { id: 't', method, params } })
  expect(check('codex', 'thread/goal/get', { threadId: 't' }).ok).toBe(true)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', objective: '跑完实现', tokenBudget: 5000 }).ok).toBe(true)
  expect(check('codex', 'thread/goal/clear', { threadId: 't', origin: 'automatic' }).ok).toBe(false)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', status: 'complete' }).ok).toBe(false)
  expect(check('claude', 'thread/goal/get', { threadId: 't' }).ok).toBe(false)
  expect(check('codex', 'review/start', { threadId: 't', target: { type: 'uncommittedChanges' } }).ok).toBe(false)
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
  it.each(['terminal', 'chat'] as const)('下发保存过的对话模式 %s，不下发路径', async (terminalView) => {
    const { mobileAgentsFromSettings } = await import('./gatewayPolicy')
    const result = mobileAgentsFromSettings({ agents: { local: {
      claude: { enabled: true, path: '/opt/claude', conversationMode: 'terminal', terminalView },
      codex: { enabled: true, conversationMode: 'chat' },
    } } })
    expect(result.agents.local?.claude).toMatchObject({ enabled: true, conversationMode: 'terminal', terminalView })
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

it('手机管理项目要求指定主机、项目和路径', () => {
  const params = { targetId: 'local', id: 'p', path: '/demo', action: 'hide' }
  expect(checkRpcWhitelist('mobile.projects.manage', params).ok).toBe(true)
  expect(checkRpcWhitelist('mobile.projects.manage', { ...params, action: 'remove' }).ok).toBe(true)
  expect(checkRpcWhitelist('mobile.projects.manage', { ...params, action: 'trust' }).ok).toBe(true)
  for (const bad of [{ path: '' }, { id: null }, { targetId: ' ' }, { action: 'revoke' }]) {
    expect(checkRpcWhitelist('mobile.projects.manage', { ...params, ...bad }).ok).toBe(false)
  }
  expect(checkRpcWhitelist('projects.remove', params).ok).toBe(false)
})

it('手机添加项目要求明确的信任选择，且只转发目录、主机和信任选择', () => {
  const params = { targetId: 'local', path: '/demo', trusted: true }
  expect(checkRpcWhitelist('mobile.projects.add', params).ok).toBe(true)
  for (const invalid of [{ trusted: undefined }, { trusted: 'true' }, { path: 'relative' }, { targetId: '' }]) {
    expect(checkRpcWhitelist('mobile.projects.add', { ...params, ...invalid }).ok).toBe(false)
  }
  expect(forwardRpcParams({ params: { ...params, id: 'other', hidden: true, extraDirs: ['/another'] } }, 'mobile.projects.add')).toEqual(params)
})

it('手机只可让 pi 查询列出的 OpenCode 提供方，不能指定地址或认证参数', () => {
  const request = (agent: string, params: object) => ({
    agent, targetId: 'local', msg: { id: 'q', method: 'qingcode/pi/quota/read', params },
  })
  const params = { provider: 'opencode-go-zen' }
  const source = request('pi', { ...params, url: 'https://example.invalid', token: 'ignored', piPath: '/tmp/pi' })
  expect(checkRpcWhitelist('codex.send', source).ok).toBe(true)
  expect(forwardRpcParams({ params: source }, 'codex.send')).toEqual(request('pi', params))
  expect(checkRpcWhitelist('codex.send', request('pi', { provider: 'opencode-other' })).ok).toBe(false)
  for (const agent of ['codex', 'claude']) expect(checkRpcWhitelist('codex.send', request(agent, params)).ok).toBe(false)
})

it('mobile can use a node translation profile without configuring providers', () => {
  const allowed = (method: string) => checkRpcWhitelist('server.req', { method, targetId: 'node', params: {
    threadId: 'thread', agent: 'pi', enabled: true,
  } }).ok
  for (const method of ['translation.read', 'translation.toggle', 'translation.skip', 'translation.cancel', 'translation.reply']) expect(allowed(method)).toBe(true)
  for (const method of ['translation.configure', 'translation.test', 'translation.models', 'translation.clear']) expect(allowed(method)).toBe(false)
})
