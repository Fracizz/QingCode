import { describe, expect, it } from 'vitest'
import { terminalChatLock } from './terminalChatLock'

describe('terminalChatLock', () => {
  it('CLI 运行中只读并指向终端，退出后仍只读，普通对话不受影响', () => {
    expect(terminalChatLock({ terminalMode: true, ranInTerminal: true, termId: 't1' })).toEqual({ state: 'live', termId: 't1' })
    expect(terminalChatLock({ terminalMode: true, ranInTerminal: true, termId: null })).toEqual({ state: 'exited' })
    expect(terminalChatLock({ terminalMode: true, ranInTerminal: false })).toBeNull()
    // 不支持终端模式的 Agent 不会出现终端对话。
    expect(terminalChatLock({ terminalMode: false, ranInTerminal: true, termId: 't1' })).toBeNull()
  })
})
