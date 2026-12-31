import { describe, expect, it, vi } from 'vitest'
import { MobileTerminals } from './terminals'

const projects = [{ id: 'project', targetId: 'local', path: '/work/demo' }]
const request = { targetId: 'local', projectId: 'project' }

describe('手机终端授权', () => {
  it('批量发现仅返回本目标所选可见项目的活动终端聊天，不预热或订阅', async () => {
    const mobile = new MobileTerminals()
    const query = { targetId: 'local', projectIds: ['project', 'second', 'missing', 'hidden', 'remote'] }
    const chat = { termId: 'chat', agent: { kind: 'claude', sessionId: 'session' }, cwd: '/work/demo', alive: true, terminalChat: true }
    const invoke = vi.fn(async (method: string) => method === 'projects.list' ? [
      ...projects, { id: 'second', targetId: 'local', path: '/work/second' },
      { id: 'hidden', targetId: 'local', path: '/hidden', hidden: true },
      { id: 'unselected', targetId: 'local', path: '/unselected' },
      { id: 'remote', targetId: 'other', path: '/remote' },
    ] : { terminals: [
      { ...chat, args: ['--session-id', 'session'], urls: ['http://localhost'] }, { ...chat, alive: false }, { ...chat, agent: undefined }, { ...chat, terminalChat: false },
      ...['hidden', 'remote', 'missing', 'unselected'].map((name) => ({ ...chat, cwd: '/' + name })),
    ] })
    await expect(mobile.run(invoke, 'a', 'mobile.term.list', query)).rejects.toMatchObject({ code: 'terminal_disabled' })
    mobile.setEnabled(true)
    expect(await mobile.run(invoke, 'a', 'mobile.term.list', query)).toEqual({ chats: [{ projectId: 'project', terminals: [chat] }] })
    expect(invoke.mock.calls).toEqual([
      ['projects.list', { targetId: 'local' }],
      ['server.req', { targetId: 'local', method: 'term.list', params: {} }],
    ])
    expect(mobile.toDevice({ targetId: 'local', name: 'term.activity', payload: { termId: 'chat', busy: true } })).toBeNull()
  })

  it('按设备与项目授权并只转发已接回的终端', async () => {
    const mobile = new MobileTerminals()
    const opened: Record<string, unknown>[] = []
    const invoke = vi.fn(async (method: string, raw: unknown) => {
      if (method === 'projects.list') return projects
      const outer = raw as { method: string; params: Record<string, unknown> }
      if (outer.method === 'term.open') {
        opened.push(outer.params)
        return { termId: outer.params.termId }
      }
      if (outer.method === 'term.list') return { terminals: [...opened, { termId: 'desktop-term' }] }
      return {}
    })
    await expect(mobile.run(invoke, 'a', 'mobile.term.open', request)).rejects.toMatchObject({ code: 'terminal_disabled' })
    expect(invoke).not.toHaveBeenCalled()
    mobile.setEnabled(true)
    const result = await mobile.run(invoke, 'a', 'mobile.term.open', {
      ...request, shell: 'custom', cwd: '/untrusted', env: { A: 'x' }, termId: 'desktop-term',
    }) as { termId: string }
    expect(opened[0]).toEqual({ termId: result.termId, cwd: '/work/demo', cols: undefined, rows: undefined })
    await mobile.run(invoke, 'a', 'mobile.term.write', { ...request, termId: result.termId, data: 'DQ==', shortcut: true })
    expect(invoke).toHaveBeenLastCalledWith('server.req', {
      targetId: 'local', method: 'term.write', params: { termId: result.termId, data: 'DQ==', shortcut: true },
    })
    expect(await mobile.run(invoke, 'a', 'mobile.term.list', request)).toMatchObject({ terminals: [{ termId: result.termId }] })
    expect(await mobile.run(invoke, 'b', 'mobile.term.list', request)).toEqual({ terminals: [] })
    await expect(mobile.run(invoke, 'b', 'mobile.term.attach', { ...request, termId: result.termId })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(mobile.run(invoke, 'a', 'mobile.term.attach', { ...request, projectId: 'unknown', termId: result.termId })).rejects.toMatchObject({ code: 'not_found' })

    const output = { targetId: 'local', name: 'term.data', payload: { termId: result.termId, seq: 1, data: 'YQ==' } }
    expect(mobile.toDevice(output)).toBeNull()
    await mobile.run(invoke, 'a', 'mobile.term.attach', { ...request, termId: result.termId, sinceSeq: 0 })
    expect(mobile.toDevice(output)).toEqual({
      deviceId: 'a',
      event: { name: 'mobile.terminal', payload: { ...output, projectId: 'project' } },
    })
    const changed = { targetId: 'local', name: 'term.chatChanged', payload: { termId: result.termId, sessionId: 's' } }
    expect(mobile.toDevice(changed)).toEqual({
      deviceId: 'a', event: { name: 'mobile.terminal', payload: { ...changed, projectId: 'project' } },
    })
    expect(mobile.toDevice({ ...changed, targetId: 'remote' })).toBeNull()
    expect(mobile.toDevice({ ...output, targetId: 'remote' })).toBeNull()
    await mobile.run(invoke, 'a', 'mobile.term.detach', { ...request, termId: result.termId })
    expect(mobile.toDevice(output)).toBeNull()
    await mobile.run(invoke, 'a', 'mobile.term.attach', { ...request, termId: result.termId })
    mobile.disconnectDevice('a')
    expect(mobile.toDevice(output)).toBeNull()
  })
})

describe('终端运行状态', () => {
  it('term.list 保留 busy，term.activity 只转发给已接回该终端的设备', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    // 同项目的 Agent 终端：可接管，且 busy 字段随列表原样透传。
    const info = { termId: 'desktop-agent', cwd: '/work/demo', backend: 'python', agent: { kind: 'codex' }, busy: true, alive: true }
    const invoke = vi.fn(async (method: string, raw: unknown) => {
      if (method === 'projects.list') return projects
      const outer = raw as { method: string; params: Record<string, unknown> }
      if (outer.method === 'term.list') return { terminals: [info] }
      if (outer.method === 'term.open') return info
      return info
    })
    expect(await mobile.run(invoke, 'a', 'mobile.term.open', request)).toEqual(info)
    expect(await mobile.run(invoke, 'a', 'mobile.term.list', request)).toEqual({ terminals: [info] })

    const activity = { targetId: 'local', name: 'term.activity', payload: { termId: info.termId, busy: true } }
    expect(mobile.toDevice(activity)).toBeNull()
    await mobile.run(invoke, 'a', 'mobile.term.attach', { ...request, termId: info.termId, sinceSeq: 0 })
    expect(mobile.toDevice(activity)).toEqual({
      deviceId: 'a',
      event: { name: 'mobile.terminal', payload: { ...activity, projectId: 'project' } },
    })
    const idle = { ...activity, payload: { termId: info.termId, busy: false } }
    expect(mobile.toDevice(idle)).toMatchObject({ event: { payload: { payload: { busy: false } } } })
    expect(mobile.toDevice({ ...activity, name: 'term.unknown' })).toBeNull()
  })
})

describe('手机终端对话模式', () => {
  function fakeTarget(settings: unknown = {}) {
    const terminals: Record<string, unknown>[] = []
    const calls: { method: string; params: Record<string, unknown> }[] = []
    const invoke = vi.fn(async (method: string, raw: unknown) => {
      if (method === 'projects.list') return projects
      if (method === 'settings.get') return settings
      const outer = raw as { method: string; params: Record<string, unknown> }
      calls.push(outer)
      if (outer.method === 'term.open') {
        const info = { ...outer.params, cwd: outer.params.cwd, backend: 'python', ...(outer.params.agent ? { agent: { kind: (outer.params.agent as { kind: string }).kind } } : {}) }
        terminals.push(info)
        return info
      }
      if (outer.method === 'term.list') return { terminals }
      if (outer.method === 'fs.stat') throw Object.assign(new Error('不存在'), { code: 'not_found' })
      return {}
    })
    return { invoke, terminals, calls }
  }

  it('启动 Agent 时由电脑设置填路径，手机传入的路径被忽略', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    const { invoke, calls } = fakeTarget({ agents: { local: { claude: { enabled: true, path: '/opt/claude', configDir: '/cfg' } } } })
    await mobile.run(invoke, 'a', 'mobile.term.open', {
      ...request, agent: { kind: 'claude', from: 'abc', fork: true, forkName: '排查（分支）', runtime: { claudePath: '/evil' } },
    })
    expect(calls[0]!.params.agent).toEqual({
      kind: 'claude', from: 'abc', fork: true, forkName: '排查（分支）', runtime: { claudePath: '/opt/claude', claudeConfigDir: '/cfg' },
    })
    const forkAt = '10000000-0000-4000-8000-000000000000'
    await mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'claude', from: 'abc', fork: true, forkAt } })
    expect(calls.findLast(({ method }) => method === 'term.open')!.params.agent).toMatchObject({ from: 'abc', fork: true, forkAt })
    for (const agent of [{ kind: 'claude', from: 'abc', forkAt }, { kind: 'claude', from: 'abc', fork: true, forkAt: 'a;b' }]) {
      await expect(mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent })).rejects.toMatchObject({ code: 'invalid_params' })
    }
    await expect(mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'claude', from: 'a;b' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'other' } })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('新建 Claude 会话透传手机记住的模型与强度，续接或非法值拒绝', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    const { invoke, calls } = fakeTarget({})
    await mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'claude', newChat: true, model: 'claude-opus-5-5[1m]', effort: 'max' } })
    expect(calls[0]!.params.agent).toMatchObject({ kind: 'claude', model: 'claude-opus-5-5[1m]', effort: 'max' })
    for (const agent of [
      { kind: 'claude', from: 'old', model: 'claude-opus-5-5' },
      { kind: 'pi', effort: 'high' },
      { kind: 'claude', model: 'bad model' },
      { kind: 'claude', effort: 'turbo' },
    ]) {
      await expect(mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent })).rejects.toMatchObject({ code: 'invalid_params' })
    }
  })

  it('仅新建 Claude 聊天透传入口标记', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    const { invoke, calls } = fakeTarget({})
    for (const agent of [{ kind: 'claude', newChat: true }, { kind: 'claude' }, { kind: 'claude', from: 'old', newChat: true }]) {
      await mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent })
    }
    expect(calls[0]!.params.agent).toMatchObject({ newChat: true })
    expect(calls[1]!.params.agent).not.toHaveProperty('newChat')
    expect(calls[2]!.params.agent).not.toHaveProperty('newChat')
  })

  it('已禁用的 Agent 不能在终端启动', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    const { invoke } = fakeTarget({ agents: { local: { pi: { enabled: false } } } })
    await expect(mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'pi' } })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('同项目的 Agent 终端可被其他设备接管，普通终端和其他项目的仍隔离', async () => {
    const mobile = new MobileTerminals()
    mobile.setEnabled(true)
    const { invoke, terminals } = fakeTarget()
    terminals.push(
      { termId: 'desktop-agent', cwd: '/work/demo/', backend: 'python', agent: { kind: 'codex' } },
      { termId: 'desktop-shell', cwd: '/work/demo', backend: 'python' },
      { termId: 'other-agent', cwd: '/work/other', backend: 'python', agent: { kind: 'claude' } },
    )
    const own = await mobile.run(invoke, 'a', 'mobile.term.open', { ...request, agent: { kind: 'claude' } }) as { termId: string }
    const listed = await mobile.run(invoke, 'b', 'mobile.term.list', request) as { terminals: { termId: string }[] }
    expect(listed.terminals.map((item) => item.termId).sort()).toEqual(['desktop-agent', own.termId].sort())
    await mobile.run(invoke, 'b', 'mobile.term.attach', { ...request, termId: own.termId })
    const output = { targetId: 'local', name: 'term.data', payload: { termId: own.termId, seq: 1, data: 'YQ==' } }
    expect(mobile.toDevice(output)?.deviceId).toBe('b')
    // a 接回时接管事件流；b 随后 detach 不会取消 a 的订阅。
    await mobile.run(invoke, 'a', 'mobile.term.attach', { ...request, termId: own.termId })
    await mobile.run(invoke, 'b', 'mobile.term.detach', { ...request, termId: own.termId })
    expect(mobile.toDevice(output)?.deviceId).toBe('a')
    await expect(mobile.run(invoke, 'b', 'mobile.term.write', { ...request, termId: 'desktop-shell', data: 'YQ==' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(mobile.run(invoke, 'b', 'mobile.term.write', { ...request, termId: 'other-agent', data: 'YQ==' })).rejects.toMatchObject({ code: 'forbidden' })
    // 未列出前也能按需核实后写入。
    const fresh = new MobileTerminals()
    fresh.setEnabled(true)
    await expect(fresh.run(invoke, 'c', 'mobile.term.write', { ...request, termId: 'desktop-agent', data: 'YQ==' })).resolves.toBeDefined()
  })

  it('上传写到项目的 terminal-paste 目录并返回目标机路径', async () => {
    const mobile = new MobileTerminals({ now: () => new Date(2026, 11, 7, 9, 5, 3, 42) })
    mobile.setEnabled(true)
    const { invoke, calls } = fakeTarget()
    const result = await mobile.run(invoke, 'a', 'mobile.term.upload', { ...request, name: '../截图 (1).png', data: 'aGVsbG8=' })
    expect(result).toEqual({ path: '/work/demo/.qingcode/terminal-paste/20261207-090503-042/截图_1.png' })
    expect(calls.map((call) => call.method)).toEqual(['fs.mkdir', 'fs.write', 'fs.write'])
    expect(calls[0]!.params).toEqual({ path: '/work/demo/.qingcode/terminal-paste/20261207-090503-042', recursive: false })
    expect(calls[1]!.params).toMatchObject({ path: '/work/demo/.qingcode/terminal-paste/.gitignore', content: '*\n' })
    expect(calls[2]!.params).toMatchObject({ encoding: 'base64', content: 'aGVsbG8=' })
    await expect(mobile.run(invoke, 'a', 'mobile.term.upload', { ...request, name: 'a', data: 'not base64!' })).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('终端路径工具', () => {
  it('按目标机风格拼路径与比较目录', async () => {
    const { joinTargetPath, terminalPathKey, safeUploadName } = await import('./terminals')
    expect(joinTargetPath('D:\\code\\demo\\', '.qingcode', 'x')).toBe('D:\\code\\demo\\.qingcode\\x')
    expect(joinTargetPath('/D:/code/demo', 'a')).toBe('D:/code/demo/a')
    expect(terminalPathKey('/D:/Code/Demo', true)).toBe(terminalPathKey('d:\\code\\demo\\', true))
    expect(safeUploadName('..\\..\\a$b.txt')).toBe('a_b.txt')
    expect(safeUploadName('')).toBe('file')
  })
})

describe('手机项目终端预热', () => {
  it('按连接开关声明 Shell 与默认走终端的 Agent，runtime 与手机 term.open 一致', async () => {
    const { mobilePrewarmDeclaration } = await import('./terminals')
    // Claude 默认使用 SDK 对话，选择终端或终端聊天的目标才预热 CLI。
    expect(mobilePrewarmDeclaration({}, 't1', '/work')).toEqual({ cwd: '/work', shell: true, agents: [] })
    for (const terminalView of ['chat', 'terminal', 'sdk']) {
      expect(mobilePrewarmDeclaration({ terminalPrewarm: { t1: true }, agents: { t1: { claude: { terminalView } } } }, 't1', '/work'))
        .toEqual({ cwd: '/work', shell: true, agents: terminalView === 'sdk' ? [] : [{ kind: 'claude' }] })
    }
    expect(mobilePrewarmDeclaration({ terminalPrewarm: { t1: false, t2: true } }, 't1', '/work')).toBeNull()
    expect(mobilePrewarmDeclaration({
      terminalPrewarm: { t1: true },
      agents: { t1: { codex: { enabled: true, conversationMode: 'terminal', configDir: '/cfg' }, claude: { enabled: false } } },
    }, 't1', '/work')).toEqual({ cwd: '/work', shell: true, agents: [{ kind: 'codex', runtime: { codexHome: '/cfg' } }] })
  })

  it('读列表时替手机声明预热，4 分钟内不重复', async () => {
    let now = 0
    const mobile = new MobileTerminals({ now: () => new Date(now) })
    mobile.setEnabled(true)
    const calls: string[] = []
    const invoke = vi.fn(async (method: string, params: unknown) => {
      if (method === 'projects.list') return projects
      if (method === 'settings.get') return { terminalPrewarm: { local: true } }
      const inner = params as { method: string; params: unknown }
      calls.push(inner.method)
      return inner.method === 'term.list' ? { terminals: [] } : {}
    })
    await mobile.run(invoke, 'a', 'mobile.term.list', request)
    await vi.waitFor(() => expect(calls).toContain('term.prewarm'))
    await mobile.run(invoke, 'a', 'mobile.term.list', request)
    now += 5 * 60 * 1000
    await mobile.run(invoke, 'a', 'mobile.term.list', request)
    await vi.waitFor(() => expect(calls.filter((method) => method === 'term.prewarm')).toHaveLength(2))
  })

  it('按手机新建 Claude 时的模型与强度声明，换模型立即更新，两台手机不互相触发，无效值忽略', async () => {
    const mobile = new MobileTerminals({ now: () => new Date(0) })
    mobile.setEnabled(true)
    const declared: unknown[] = []
    const invoke = vi.fn(async (method: string, params: unknown) => {
      if (method === 'projects.list') return projects
      if (method === 'settings.get') return { terminalPrewarm: { local: true }, agents: { local: { claude: { terminalView: 'chat' } } } }
      const inner = params as { method: string; params: { agents: unknown[] } }
      if (inner.method === 'term.prewarm') declared.push(inner.params.agents)
      return inner.method === 'term.list' ? { terminals: [] } : {}
    })
    const list = (device: string, launchModel?: unknown) => mobile.run(invoke, device, 'mobile.term.list', { ...request, launchModel })
    const opus = { model: 'claude-opus-5-5', effort: 'high' }
    const sonnet = { model: 'claude-sonnet-5-5' }
    await list('a', opus)
    await vi.waitFor(() => expect(declared).toEqual([[{ kind: 'claude', ...opus }]]))
    await list('a', sonnet)
    await vi.waitFor(() => expect(declared).toHaveLength(2))
    expect(declared[1]).toEqual([{ kind: 'claude', ...sonnet }])
    await list('b', opus)
    await vi.waitFor(() => expect(declared).toHaveLength(3))
    for (let i = 0; i < 3; i++) { await list('a', sonnet); await list('b', opus) }
    await Promise.resolve()
    expect(declared).toHaveLength(3)
    await list('c', { model: 'bad model', effort: 'turbo' })
    await vi.waitFor(() => expect(declared).toHaveLength(4))
    expect(declared[3]).toEqual([{ kind: 'claude' }])
  })
})

it('手机终端聊天沿用终端授权，项目路径和参数由网关限定', async () => {
  const mobile = new MobileTerminals()
  const agent = { termId: 'agent', cwd: '/work/demo', agent: { kind: 'claude' }, alive: true }
  const invoke = vi.fn(async (method: string, _params: unknown) => method === 'projects.list' ? projects : { terminals: [agent] })
  const raw = { ...request, termId: 'agent', sessionId: 'sid', projectRoot: '/other', configDir: '/other', text: 'text' }
  await expect(mobile.run(invoke, 'a', 'mobile.term.chatRead', raw)).rejects.toMatchObject({ code: 'terminal_disabled' })
  mobile.setEnabled(true)
  await expect(mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, termId: 'unknown' })).rejects.toMatchObject({ code: 'forbidden' })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'respond', decisionSeq: 7, text: '2', revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'respond', decisionSeq: 7, text: '2', revision: 'r', sendId: 'u' } })
  await expect(mobile.run(invoke, 'a', 'mobile.term.chatRestart', { ...raw, termId: 'unknown' })).rejects.toMatchObject({ code: 'forbidden' })
  await mobile.run(invoke, 'a', 'mobile.term.chatRestart', { ...raw, revision: 'r', access: 'fullAccess', args: ['x'] })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRestart',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', access: 'fullAccess', revision: 'r' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'clearRestoredPrompt', screenSeq: 8, text: undefined, revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'clearRestoredPrompt', screenSeq: 8, revision: 'r', sendId: 'u' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'clearSentPrompt', screenSeq: 9, text: undefined, revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'clearSentPrompt', screenSeq: 9, revision: 'r', sendId: 'u' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'stashPrompt', screenSeq: 9, text: undefined, revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'stashPrompt', screenSeq: 9, revision: 'r', sendId: 'u' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'taskStop', screenSeq: 9, text: undefined, revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'taskStop', screenSeq: 9, revision: 'r', sendId: 'u' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatInput', { ...raw, action: 'rewindUp', screenSeq: 9, text: undefined, revision: 'r', sendId: 'u' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatInput',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'rewindUp', screenSeq: 9, revision: 'r', sendId: 'u' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatRead', raw)
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRead',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatRead', { ...raw, includeImages: true })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRead',
    params: { termId: 'agent', sessionId: 'sid', includeImages: true, projectRoot: '/work/demo' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatRead', { ...raw, includeSkills: true, skills: [{ name: 'login' }] })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRead',
    params: { termId: 'agent', sessionId: 'sid', includeSkills: true, projectRoot: '/work/demo' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatRead', { ...raw, quick: true })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRead',
    params: { termId: 'agent', sessionId: 'sid', quick: true, projectRoot: '/work/demo' } })
})

it('手机共享终端队列沿用项目授权，不能覆盖主机、项目或传递终端按键', async () => {
  const mobile = new MobileTerminals()
  const agent = { termId: 'agent', cwd: '/work/demo', agent: { kind: 'claude' }, alive: true }
  const invoke = vi.fn(async (method: string, _params: unknown) => method === 'projects.list' ? projects : { terminals: [agent] })
  const items = [{ text: '手机排队', images: [] }]
  const raw = { ...request, termId: 'agent', sessionId: 'sid', projectRoot: '/other', data: 'raw', action: 'replace', version: 'v', items }
  await expect(mobile.run(invoke, 'a', 'mobile.term.chatQueue', raw)).rejects.toMatchObject({ code: 'terminal_disabled' })
  mobile.setEnabled(true)
  await expect(mobile.run(invoke, 'a', 'mobile.term.chatQueue', { ...raw, termId: 'other' })).rejects.toMatchObject({ code: 'forbidden' })
  await mobile.run(invoke, 'a', 'mobile.term.chatRead', { ...raw, queueVersion: 'v' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatRead',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', queueVersion: 'v' } })
  await mobile.run(invoke, 'a', 'mobile.term.chatQueue', raw)
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatQueue',
    params: { termId: 'agent', sessionId: 'sid', projectRoot: '/work/demo', action: 'replace', version: 'v', items } })
  await mobile.run(invoke, 'a', 'mobile.term.chatQueue', { ...raw, turn: 'original-turn' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatQueue',
    params: expect.objectContaining({ projectRoot: '/work/demo', action: 'replace', turn: 'original-turn' }) })
  await mobile.run(invoke, 'a', 'mobile.term.chatQueue', { ...raw, action: 'claimItem', index: 1 })
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'term.chatQueue',
    params: expect.objectContaining({ termId: 'agent', projectRoot: '/work/demo', action: 'claimItem', index: 1 }) })
})

it('the mobile account terminal uses the computer profile and never takes auth commands from the request', async () => {
  const mobile = new MobileTerminals()
  mobile.setEnabled(true)
  const invoke = vi.fn(async (method: string, raw: unknown) => {
    if (method === 'projects.list') return projects
    if (method === 'settings.get') return { agents: { local: { claude: { configDir: '/saved' } } } }
    return (raw as { params: unknown }).params
  })
  const params = await mobile.run(invoke, 'device', 'mobile.term.open', {
    ...request, accountTerminal: { kind: 'claude', runtime: { claudePath: '/custom' } }, args: ['auth', 'logout'],
  })
  expect(params).toEqual({ termId: expect.any(String), cwd: '/work/demo', cols: undefined, rows: undefined,
    accountTerminal: { kind: 'claude', runtime: { claudeConfigDir: '/saved' } } })
})
