import type { TermInfo } from '@qn/protocol'
import { describe, expect, it } from 'vitest'
import { terminalTitles } from './terminalTitles'

const term = (termId: string, extra: Partial<TermInfo> = {}) => ({ termId, shell: '/bin/bash', alive: true, startedAt: 1, ...extra }) as TermInfo

describe('terminalTitles', () => {
  it('与电脑终端标签同名：Agent 终端取会话标题，普通终端为 Shell 名加序号', () => {
    const threads = [
      { id: 's1', agent: 'claude' as const, title: '  迁移 minio  ' },
      { id: 'old', agent: 'claude' as const, title: '排查日志' },
    ]
    expect(terminalTitles([
      term('a', { agent: { kind: 'claude', sessionId: 's1' } }),
      term('b', { shell: 'C:\\Windows\\System32\\pwsh.exe' }),
      term('c', { agent: { kind: 'claude', sessionId: 'n2', from: 'old', fork: true } }),
      term('d', { agent: { kind: 'claude', from: 'old' } }),
      term('e', { agent: { kind: 'codex' } }),
      term('f', { agent: { kind: 'claude', sessionId: 'unknown' } }),
    ], threads)).toEqual({
      a: '迁移 minio',
      b: 'pwsh.exe 2',
      c: '排查日志（分支）',
      d: '排查日志',
      e: '新对话',
      f: '新对话',
    })
  })

  it('从启动名称切换到 CLI 持久化的标题，随后跟随手动改名', () => {
    const name = '排查日志（分支）'
    const terminal = term('a', { agent: { kind: 'claude', sessionId: 'fork', from: 'source', fork: true, forkName: name } })
    const source = { id: 'source', agent: 'claude' as const, title: '排查日志' }
    expect(terminalTitles([terminal], [source])).toEqual({ a: name })
    expect(terminalTitles([terminal], [source, { ...source, id: 'fork', title: name }])).toEqual({ a: name })
    expect(terminalTitles([terminal], [source, { ...source, id: 'fork', title: '手动命名' }])).toEqual({ a: '手动命名' })
  })
})
