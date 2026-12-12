import type { TermInfo } from '../../protocol/src/workspace'
import { describe, expect, it } from 'vitest'
import { terminalForkRequest, terminalSessionId, terminalThreadLinks } from './terminalThreads'

const term = (patch: Partial<TermInfo>): TermInfo => ({
  termId: 't', cwd: '/p', shell: 'sh', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
  lastSeq: 0, cols: 80, rows: 24, startedAt: 0, ...patch,
})

describe('terminalThreadLinks', () => {
  it('会话 id：优先 sessionId，直接续接取 from，Codex 新建或分支未知', () => {
    expect(terminalSessionId(term({ agent: { kind: 'claude', sessionId: 's1', from: 'old', fork: true } }))).toBe('s1')
    expect(terminalSessionId(term({ agent: { kind: 'codex', from: 'old' } }))).toBe('old')
    expect(terminalSessionId(term({ agent: { kind: 'codex', from: 'old', fork: true } }))).toBeUndefined()
    expect(terminalSessionId(term({ agent: { kind: 'codex' } }))).toBeUndefined()
    expect(terminalSessionId(term({}))).toBeUndefined()
  })

  it('运行中的 Agent 终端关联到会话，同一会话取最近启动的终端；普通终端忽略', () => {
    const { running, hibernated } = terminalThreadLinks([
      term({ termId: 'a', startedAt: 1, agent: { kind: 'claude', sessionId: 's1' } }),
      term({ termId: 'b', startedAt: 2, busy: true, status: { state: 'working', source: 'hook' }, agent: { kind: 'claude', sessionId: 's1' } }),
      term({ termId: 'c', startedAt: 3 }),
    ])
    expect(running).toEqual({ 'claude:s1': { termId: 'b', busy: true, status: { state: 'working', source: 'hook' } } })
    expect(hibernated).toEqual({})
  })

  it('休眠退出的会话单独标出，又在终端续接后不再算休眠', () => {
    const exited = term({ termId: 'a', alive: false, exit: { code: null, signal: null, reason: 'hibernated' }, agent: { kind: 'pi', sessionId: 'p1' } })
    const quit = term({ termId: 'b', alive: false, exit: { code: 0, signal: null }, agent: { kind: 'pi', sessionId: 'p2' } })
    expect(terminalThreadLinks([exited, quit])).toEqual({ running: {}, hibernated: { 'pi:p1': true } })
    const resumed = term({ termId: 'c', startedAt: 5, agent: { kind: 'pi', from: 'p1' } })
    expect(terminalThreadLinks([exited, resumed]).hibernated).toEqual({})
  })
})

describe('terminalForkRequest', () => {
  const agents = ['codex', 'claude', 'pi'] as const
  it.each(agents)('%s 使用当前会话，只有支持命名的 Agent 携带分支名', (kind) => {
    expect(terminalForkRequest({ kind, sessionId: 'current', from: 'parent', fork: true }, agents, '标题')).toEqual({
      kind, from: 'current', fork: true, ...(kind === 'codex' ? {} : { forkName: '标题（分支）' }),
    })
    expect(terminalForkRequest({ kind, from: 'resumed' }, agents)).toEqual({ kind, from: 'resumed', fork: true })
    expect(terminalForkRequest({ kind, from: 'parent', fork: true }, agents)).toBeUndefined()
    expect(terminalForkRequest({ kind, sessionId: 'current' }, [])).toBeUndefined()
    expect(terminalForkRequest({ kind }, agents)).toBeUndefined()
  })

  it('普通 Shell 不提供分支', () => {
    expect(terminalForkRequest(undefined, agents)).toBeUndefined()
  })
})
