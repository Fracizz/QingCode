import { describe, expect, it } from 'vitest'
import { isTerminalDelegationStatus, parseDelegationBridgeAction, withoutAgentToolGuide } from './delegation'

describe('派发协议', () => {
  const start = { operation: 'start', target: 't'.repeat(128), agent: 'codex', cwd: '/repo', prompt: 'p'.repeat(32000) }
  it('按契约保留字段和长度边界，丢弃主控传入的访问档位', () => {
    expect(parseDelegationBridgeAction({ ...start, access: 'fullAccess' })).toEqual(start)
    for (const patch of [
      { prompt: start.prompt + 'p' }, { target: start.target + 't' }, { agent: 'other' },
      { cwd: 'relative' }, { cwd: '/repo\0other' }, { prompt: '  ' },
    ]) expect(parseDelegationBridgeAction({ ...start, ...patch })).toBeUndefined()
    expect(parseDelegationBridgeAction({ ...start, agent: 'pi', cwd: 'C:\\repos\\app' })).toMatchObject({ agent: 'pi' })
    expect(parseDelegationBridgeAction({ operation: 'send', id: 'i'.repeat(128), prompt: start.prompt })).toBeDefined()
    expect(parseDelegationBridgeAction({ operation: 'stop', id: 'i'.repeat(129) })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'read' })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'wait', id: 'task' })).toBeUndefined()
  })

  it('终态与说明块过滤独立于项目工具', () => {
    expect(['completed', 'failed', 'interrupted'].every((s) =>
      isTerminalDelegationStatus(s as 'completed' | 'failed' | 'interrupted'))).toBe(true)
    expect(isTerminalDelegationStatus('waiting')).toBe(false)
    const projectGuide = '<qingcode-project-tool>\ncommand\n</qingcode-project-tool>'
    expect(withoutAgentToolGuide('正文\n<qingcode-agent-tool>\ncommand\n</qingcode-agent-tool>\n' + projectGuide))
      .toBe('正文\n' + projectGuide)
  })
})
