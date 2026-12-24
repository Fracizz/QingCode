import type { TermInfo } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as unknown[][])
vi.mock('../workspace/serverCall', () => ({
  serverCall: vi.fn(async (...args: unknown[]) => {
    calls.push(args)
    return { applied: true }
  }),
  onServerEvt: vi.fn(() => () => undefined),
}))
import { useCodex } from '../../store/codex'
import { threadTerminalScope, useTerminalDock } from './dockState'
import { agentTerminalEntries, agentTerminalListScopes, agentTerminalTitles, bindAgentTerminals, followAgentSession, hasUnlistedAgentTerminal, hibernatedThreadKeys, parseTerminalSeen, pendingAgentTerminalTitle, removeClosedTerminal, unlistedAgentTerminals, useAgentTerminals, type AgentTerminalEntry } from './agentTerminals'

const term = (patch: Partial<TermInfo>): TermInfo => ({
  termId: 't1', cwd: '/repo', shell: '/bin/bash', args: [], pid: 1, backend: 'python', supportsResize: true,
  alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 10_000, ...patch,
})

const entry = (patch: Partial<AgentTerminalEntry>): AgentTerminalEntry => ({
  termId: 't1', cwd: '/repo', windows: false, kind: 'claude', startedAt: 10_000, ...patch,
})

const thread = (id: string, createdAt: number, agent: 'codex' | 'claude' = 'codex', cwd = '/repo') => ({ id, agent, cwd, createdAt })
const cli = (id: string, createdAt: number, cwd = '/repo') => ({ ...thread(id, createdAt, 'codex', cwd), source: 'cli' })

describe('Codex 终端跟随 /new', () => {
  it('同目录唯一的 Codex 终端跟随其后新建、更新的 cli 会话', () => {
    const entries = [entry({ kind: 'codex' })]
    const threads = [cli('first', 11_000), cli('second', 20_000), thread('chat', 30_000)]
    // 先认领最早的会话，再跟随更新的 cli 会话；对话模式（无 cli 来源）建的会话不算
    const { links, bindings } = bindAgentTerminals(entries, threads, { t1: 'first' })
    expect(bindings).toEqual({ t1: 'second' })
    expect(links).toEqual({ 'codex:second': { termId: 't1', cwd: '/repo' } })
    // 已是最新则保持
    expect(bindAgentTerminals(entries, threads, { t1: 'second' }).bindings).toEqual({ t1: 'second' })
  })

  it('续接的终端同样跟随；启动前的会话与其他目录的会话不算', () => {
    const entries = [entry({ kind: 'codex', from: 'old' })]
    expect(bindAgentTerminals(entries, [thread('old', 1_000), cli('before', 5_000), cli('elsewhere', 20_000, '/other')], {}).bindings).toEqual({})
    expect(bindAgentTerminals(entries, [thread('old', 1_000), cli('new', 20_000)], {}).links).toEqual({ 'codex:new': { termId: 't1', cwd: '/repo' } })
  })

  it('推断出的 Codex 会话告知 daemon，同一结果只告知一次', () => {
    calls.length = 0
    const store = useAgentTerminals.getState()
    store.setEntries('cx', [entry({ kind: 'codex', termId: 'k' })])
    expect(calls).toEqual([])
    // 没有会话列表时无从推断；daemon 已记录同一会话时不再告知
    store.setEntries('cx', [entry({ kind: 'codex', termId: 'k', sessionId: 'same' })])
    expect(calls).toEqual([])
    useCodex.setState({ threadLists: { [JSON.stringify(['cx', '/repo'])]: { threads: [cli('n1', 20_000)] } } as never })
    store.relink('cx')
    store.relink('cx')
    expect(calls).toEqual([['cx', 'term.agentSession', { termId: 'k', sessionId: 'n1' }]])
    expect(useAgentTerminals.getState().links.cx).toEqual({ 'codex:n1': { termId: 'k', cwd: '/repo' } })
  })

  it('关掉后开的 CLI 时另一个终端不跟随其会话，仍可跟随后续新建的会话', () => {
    const entries = [entry({ kind: 'codex', sessionId: 'first' })]
    const history = { 'codex:first': true, 'codex:closed': true } as const
    const threads = [cli('first', 11_000), cli('closed', 15_000)]
    expect(bindAgentTerminals(entries, threads, {}, history).links).toEqual({ 'codex:first': { termId: 't1', cwd: '/repo' } })
    expect(bindAgentTerminals(entries, [...threads, cli('fresh', 20_000)], {}, history).bindings).toEqual({ t1: 'fresh' })
  })

  it('同目录有多个 Codex 终端时不跟随，也不抢其他终端的会话', () => {
    const entries = [entry({ kind: 'codex', termId: 'a' }), entry({ kind: 'codex', termId: 'b', startedAt: 12_000 })]
    const threads = [cli('a1', 11_000), cli('b1', 13_000), cli('x', 20_000)]
    expect(bindAgentTerminals(entries, threads, { a: 'a1', b: 'b1' }).bindings).toEqual({ a: 'a1', b: 'b1' })
  })
})

describe('侧栏对话与 Agent 终端的关联', () => {
  it.each([true, false])('关闭 Claude 终端时，只有未入列表的占位组释放其他 Shell（已入列表=%s）', (listed) => {
    const target = 'closed'
    const scope = threadTerminalScope(target, '/repo', 'claude', 'sid')
    const dock = useTerminalDock.getState()
    const original = useAgentTerminals.getState()
    const { threadLists } = useCodex.getState()
    try {
      useTerminalDock.setState({ owners: { [target]: { t1: scope, shell: scope } } })
      useCodex.setState({ threadLists: { [JSON.stringify([target, '/repo'])]: {
        targetId: target, cwd: '/repo', loading: false, error: null,
        threads: listed ? [{ ...thread('sid', 1, 'claude'), updatedAt: 1, preview: '', title: '任务' }] : [],
      } } })
      original.setEntries(target, [entry({ sessionId: 'sid' })])
      removeClosedTerminal(target, 't1')
      dock.drop(target, 't1')
      expect(useAgentTerminals.getState().entries[target]).toEqual([])
      expect(useTerminalDock.getState().owners[target]).toEqual(listed ? { shell: scope } : {})
    } finally {
      useTerminalDock.setState(dock, true)
      useAgentTerminals.setState(original, true)
      useCodex.setState({ threadLists })
    }
  })

  it('终端里 /clear 换了会话：改关联到新会话，丢掉启动时的 from 与 fork', () => {
    const entries = [entry({ termId: 'a', sessionId: 'new-fork', from: 'old', fork: true }), entry({ termId: 'b', sessionId: 'x' })]
    const next = followAgentSession(entries, 'a', { kind: 'claude', sessionId: 's2' })!
    expect(next[0]).toEqual(entry({ termId: 'a', sessionId: 's2' }))
    expect(next[1]).toBe(entries[1])
    expect(bindAgentTerminals(next, [], {}).links).toEqual({ 'claude:s2': { termId: 'a', cwd: '/repo' }, 'claude:x': { termId: 'b', cwd: '/repo' } })
    // 会话未变、终端不存在或 Agent 不符时不改
    expect(followAgentSession(next, 'a', { kind: 'claude', sessionId: 's2' })).toBeNull()
    expect(followAgentSession(next, 'zz', { kind: 'claude', sessionId: 's3' })).toBeNull()
    expect(followAgentSession(next, 'a', { kind: 'pi', sessionId: 's3' })).toBeNull()
  })

  it('终端会话还没进入对话列表时需要加快刷新', () => {
    const listed = [{ id: 's1', agent: 'claude' as const }, { id: 'c1', agent: 'codex' as const }]
    expect(hasUnlistedAgentTerminal([entry({ sessionId: 's1' })], listed, {})).toBe(false)
    expect(hasUnlistedAgentTerminal([entry({ sessionId: 's2' })], listed, {})).toBe(true)
    // Codex 新会话未认领前 id 未知，认领后按绑定判断。
    expect(hasUnlistedAgentTerminal([entry({ kind: 'codex' })], listed, {})).toBe(true)
    expect(hasUnlistedAgentTerminal([entry({ kind: 'codex' })], listed, { t1: 'c1' })).toBe(false)
    expect(hasUnlistedAgentTerminal([], listed, {})).toBe(false)
  })

  it('列出会话尚未进入列表的终端，供侧栏占位', () => {
    const listed = [{ id: 's1', agent: 'claude' as const }]
    const fresh = entry({ termId: 't2', sessionId: 's2' })
    expect(unlistedAgentTerminals([entry({ sessionId: 's1' }), fresh], listed, {})).toEqual([fresh])
  })

  it('同会话的占位只显示可接回的那一行，其他 Agent 和未确定 ID 的终端独立保留', () => {
    const first = entry({ termId: 'first', sessionId: 's' })
    const last = entry({ termId: 'last', from: 's' })
    const other = entry({ termId: 'other', kind: 'codex' })
    const fresh = [entry({ termId: 'a' }), entry({ termId: 'b' })]
    const entries = [first, last, other, ...fresh]
    expect(unlistedAgentTerminals(entries, [], { other: 's' })).toEqual([last, other, ...fresh])
    expect(unlistedAgentTerminals(entries, [{ id: 's', agent: 'claude' }], { other: 's' })).toEqual([other, ...fresh])
  })

  it('只收录仍在运行的 Agent 终端', () => {
    const entries = agentTerminalEntries([
      term({ termId: 'shell' }),
      term({ termId: 'dead', alive: false, agent: { kind: 'claude', sessionId: 's0' } }),
      term({ termId: 'win', backend: 'conpty', cwd: 'D:\\repo', agent: { kind: 'claude', sessionId: 's1' } }),
    ])
    expect(entries).toEqual([{ termId: 'win', cwd: 'D:\\repo', windows: true, kind: 'claude', sessionId: 's1', startedAt: 10_000 }])
  })

  it('运行状态取 term.list 的初值，再随 term.activity 更新', () => {
    const store = useAgentTerminals.getState()
    store.setEntries('target', agentTerminalEntries([
      term({ termId: 'a', agent: { kind: 'claude', sessionId: 's1' }, busy: true }),
      term({ termId: 'b', agent: { kind: 'claude', sessionId: 's2' }, busy: false }),
    ]))
    expect(useAgentTerminals.getState().busy.target).toEqual({ a: true })
    store.setBusy('target', 'a', false)
    store.setBusy('target', 'b', true)
    expect(useAgentTerminals.getState().busy.target).toEqual({ a: false, b: true })
  })

  it('预设会话 id 与 Codex 直接续接按 id 关联', () => {
    const { links } = bindAgentTerminals([
      entry({ termId: 'a', sessionId: 's1' }),
      entry({ termId: 'b', kind: 'codex', from: 'c1' }),
    ], [], {})
    expect(links).toEqual({ 'claude:s1': { termId: 'a', cwd: '/repo' }, 'codex:c1': { termId: 'b', cwd: '/repo' } })
  })

  it('Codex 新会话取终端启动后同目录最早新建、未被认领的会话', () => {
    const threads = [
      thread('old', 5_000),
      thread('other-dir', 11_000, 'codex', '/elsewhere'),
      thread('first', 12_000),
      thread('second', 13_000),
      thread('claude', 11_000, 'claude'),
    ]
    const { links, bindings } = bindAgentTerminals([
      entry({ termId: 'late', kind: 'codex', startedAt: 12_500 }),
      entry({ termId: 'early', kind: 'codex', startedAt: 10_000 }),
    ], threads, {})
    expect(bindings).toEqual({ early: 'first', late: 'second' })
    expect(links['codex:first']?.termId).toBe('early')
    expect(links['codex:old']).toBeUndefined()
  })

  it('首次关联排除 appServer 和其他非 CLI 来源，优先已知 CLI，保留旧目标的无来源兼容', () => {
    const entries = [entry({ kind: 'codex' })]
    const ordinary = { ...thread('chat', 10_000), source: 'appServer' }
    const external = { ...thread('vscode', 10_000), source: 'vscode' }
    const legacy = thread('legacy', 10_000)
    expect(bindAgentTerminals(entries, [ordinary, external], {}).bindings).toEqual({})
    expect(bindAgentTerminals(entries, [ordinary, legacy, cli('mine', 11_000)], {}).bindings).toEqual({ t1: 'mine' })
    expect(bindAgentTerminals(entries, [legacy], {}).bindings).toEqual({ t1: 'legacy' })
    expect(bindAgentTerminals([entry({ kind: 'codex', from: ordinary.id })], [ordinary], {}).links['codex:chat']?.termId).toBe('t1')
  })

  it('同时启动多个 Codex 时不抢同一候选，已知分支来源可解除歧义', () => {
    const entries = [entry({ kind: 'codex', termId: 'a' }), entry({ kind: 'codex', termId: 'b', from: 'parent', fork: true })]
    expect(bindAgentTerminals(entries, [cli('one', 12_000)], {}).bindings).toEqual({})
    const fork = { ...cli('two', 12_000), forkedFrom: 'parent' }
    expect(bindAgentTerminals(entries, [fork], {}).bindings).toEqual({ b: 'two' })
    expect(bindAgentTerminals(entries, [fork, cli('one', 12_000)], {}).bindings).toEqual({ b: 'two' })
    expect(bindAgentTerminals(entries, [fork, cli('one', 12_000)], { b: 'two' }).bindings).toEqual({ a: 'one', b: 'two' })
  })

  it('创建时间并列的不同 CLI 会话不靠列表顺序猜，重复列表中的同一 ID 仍可认领', () => {
    const entries = [entry({ kind: 'codex' })]
    const threads = [cli('first', 10_000), cli('other', 10_000)]
    expect(bindAgentTerminals(entries, threads, {}).bindings).toEqual({})
    expect(bindAgentTerminals(entries, threads, { t1: 'previous' }).bindings).toEqual({ t1: 'previous' })
    expect(bindAgentTerminals(entries, [cli('first', 10_000), cli('first', 10_000)], {}).bindings).toEqual({ t1: 'first' })
  })

  it('已认领的 Codex 会话保持不变，分支终端不认领来源会话', () => {
    const threads = [thread('newer', 11_000), thread('bound', 15_000), thread('source', 12_000)]
    expect(bindAgentTerminals([entry({ kind: 'codex' })], threads, { t1: 'bound' }).bindings).toEqual({ t1: 'bound' })
    expect(bindAgentTerminals([entry({ kind: 'codex', from: 'newer', fork: true })], threads, {}).bindings)
      .toEqual({ t1: 'source' })
  })

  it('Windows 终端目录不区分大小写和分隔符', () => {
    const { links } = bindAgentTerminals([entry({ kind: 'codex', cwd: 'D:\\Repo', windows: true })], [thread('w', 11_000, 'codex', 'd:/repo')], {})
    expect(links['codex:w']?.termId).toBe('t1')
  })

  it('终端标签取关联会话的标题，跟随 CLI 重命名', () => {
    const links = { 'claude:s1': { termId: 't1', cwd: '/repo' }, 'codex:x': { termId: 't2', cwd: '/repo' } }
    expect(agentTerminalTitles(links, [
      { id: 's1', agent: 'claude', title: ' 修复终端标签 ' },
      { id: 's1', agent: 'pi', title: '同 id 的其他 Agent' },
      { id: 'x', agent: 'codex', title: '  ' },
    ])).toEqual({ t1: '修复终端标签' })
    expect(agentTerminalTitles(undefined, [{ id: 's1', agent: 'claude', title: 'a' }])).toEqual({})
  })

  it('会话未入列表时按来源起名：续接沿用原标题，分支加标注，本地重命名优先', () => {
    const threads = [{ id: 's1', agent: 'claude' as const, title: 'k3s 迁移' }, { id: 's1', agent: 'pi' as const, title: '其他 Agent' }]
    expect(pendingAgentTerminalTitle({ kind: 'claude', from: 's1' }, threads, undefined)).toBe('k3s 迁移')
    expect(pendingAgentTerminalTitle({ kind: 'claude', from: 's1', fork: true }, threads, undefined)).toBe('k3s 迁移（分支）')
    expect(pendingAgentTerminalTitle({ kind: 'claude', from: 's1', fork: true }, threads, { 'claude:s1': ' 本地名 ' })).toBe('本地名（分支）')
    expect(pendingAgentTerminalTitle({ kind: 'claude' }, threads, undefined)).toBeUndefined()
    expect(pendingAgentTerminalTitle({ kind: 'codex', from: 's1', fork: true }, threads, undefined)).toBeUndefined()
  })
})

describe('空闲休眠的终端', () => {
  it('只取因休眠退出的 Agent 终端，Codex 新会话按认领结果取 id', () => {
    const exit = { code: null, signal: 'SIGTERM', reason: 'hibernated' as const }
    const terminals = [
      term({ termId: 'a', alive: false, exit, agent: { kind: 'claude', sessionId: 's1' } }),
      term({ termId: 'b', alive: false, exit, agent: { kind: 'codex' } }),
      term({ termId: 'c', alive: false, exit, agent: { kind: 'pi', from: 'p1' } }),
      term({ termId: 'd', alive: false, exit: { code: 0, signal: null }, agent: { kind: 'claude', sessionId: 's2' } }),
      term({ termId: 'e', alive: true, agent: { kind: 'claude', sessionId: 's3' } }),
      term({ termId: 'f', alive: false, exit, agent: { kind: 'codex' } }),
    ]
    expect(hibernatedThreadKeys(terminals, { b: 'x1' })).toEqual(['claude:s1', 'codex:x1', 'pi:p1'])
  })

  it('同步列表时记下休眠会话，重新在终端中打开后清除', () => {
    const exit = { code: null, signal: 'SIGTERM', reason: 'hibernated' as const }
    const store = useAgentTerminals.getState()
    store.syncTerminals('h', [term({ termId: 'a', alive: false, exit, agent: { kind: 'claude', sessionId: 's1' } })])
    expect(useAgentTerminals.getState().hibernated.h).toEqual({ 'claude:s1': true })
    store.setEntries('h', [entry({ termId: 'z', sessionId: 's1' })])
    expect(useAgentTerminals.getState().hibernated.h).toEqual({})
  })
})

describe('完成结果是否看过', () => {
  it('只有完成状态可记为看过；开始新一轮后重新提示，同步列表时丢弃已不再完成的记录', () => {
    const store = useAgentTerminals.getState()
    store.setStatus('s', 'a', { state: 'working', source: 'hook' })
    store.markSeen('s', ['a'])
    expect(useAgentTerminals.getState().seen.s?.a).toBeUndefined()
    store.setStatus('s', 'a', { state: 'done', source: 'hook' })
    store.markSeen('s', ['a'])
    expect(useAgentTerminals.getState().seen.s).toEqual({ a: true })
    store.setStatus('s', 'a', { state: 'working', source: 'hook' })
    expect(useAgentTerminals.getState().seen.s).toEqual({})
    store.setStatus('s', 'a', { state: 'done', source: 'hook' })
    store.markSeen('s', ['a'])
    store.syncTerminals('s', [term({ termId: 'a', status: { state: 'idle', source: 'hook' } })])
    expect(useAgentTerminals.getState().seen.s).toEqual({})
  })
})

describe('已看记录落盘', () => {
  it('只读回布尔 true 的终端，损坏或格式不对时为空', () => {
    expect(parseTerminalSeen(JSON.stringify({ t1: { a: true, b: false, c: 1 }, t2: [], t3: { d: true } }))).toEqual({ t1: { a: true }, t3: { d: true } })
    expect(parseTerminalSeen('{')).toEqual({})
    expect(parseTerminalSeen(null)).toEqual({})
    expect(parseTerminalSeen('[]')).toEqual({})
  })
})

describe('随 Agent 终端刷新的对话列表', () => {
  const entry = (cwd: string, windows = false) => ({ cwd, windows })

  it('刷新所有运行着 Agent 终端的已加载项目，不只当前项目', () => {
    const lists = [
      { targetId: 'h', cwd: '/a' },
      { targetId: 'h', cwd: '/b' },
      { targetId: 'h', cwd: '/idle' },
      { targetId: 'other', cwd: '/b' },
      { targetId: 'h', cwd: null },
    ]
    expect(agentTerminalListScopes([entry('/a'), entry('/b')], lists, 'h', '/a')).toEqual(['/a', '/b'])
    expect(agentTerminalListScopes([entry('/b')], lists, 'h', null)).toEqual(['/b'])
    expect(agentTerminalListScopes([], lists, 'h', '/a')).toEqual([])
  })

  it('当前项目列表未加载时也刷新；Windows 路径按列表自己的写法返回', () => {
    expect(agentTerminalListScopes([entry('/new')], [], 'h', '/new')).toEqual(['/new'])
    expect(agentTerminalListScopes([entry('D:\\code\\repo', true)], [{ targetId: 'h', cwd: 'd:/code/repo' }], 'h', null))
      .toEqual(['d:/code/repo'])
  })
})

describe('定期同步不重复发状态', () => {
  it('终端列表与 Agent 终端内容未变时不发新状态，变化时只换对应目标', () => {
    const store = useAgentTerminals.getState()
    const terminals = [term({ termId: 'q', busy: true, status: { state: 'working', source: 'hook' }, urls: ['http://localhost:5173'] })]
    store.syncTerminals('quiet', terminals)
    store.setEntries('quiet', agentTerminalEntries(terminals))
    const before = useAgentTerminals.getState()
    const notify = vi.fn()
    const unsubscribe = useAgentTerminals.subscribe(notify)
    store.syncTerminals('quiet', terminals.map((info) => ({ ...info })))
    store.setEntries('quiet', agentTerminalEntries(terminals))
    expect(notify).not.toHaveBeenCalled()
    expect(useAgentTerminals.getState()).toBe(before)
    // 普通终端里自报状态的 CLI 忙碌标记不被 Agent 终端列表覆盖
    expect(before.busy.quiet).toEqual({ q: true })

    store.syncTerminals('quiet', [term({ termId: 'q', status: { state: 'idle', source: 'hook' } })])
    unsubscribe()
    const after = useAgentTerminals.getState()
    expect(after.busy.quiet).toEqual({})
    expect(after.status.quiet).toEqual({ q: { state: 'idle', source: 'hook' } })
    // 其他目标的记录保持原引用
    expect(after.hibernated).toBe(before.hibernated)
  })
})
