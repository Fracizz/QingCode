import { describe, expect, it } from 'vitest'
import { hasBusyTerminal, hasRunningThread } from './keepAwake'

describe('keepAwake', () => {
  it('任一会话有运行中的轮次即为活跃', () => {
    expect(hasRunningThread({})).toBe(false)
    expect(hasRunningThread({ a: { state: { threads: { t: { status: 'idle' } } } }, b: undefined })).toBe(false)
    expect(hasRunningThread({ a: { state: { threads: { t: { status: 'idle' }, u: { status: 'running' } } } } })).toBe(true)
  })

  it('任一 Agent 终端在工作即为活跃', () => {
    expect(hasBusyTerminal({ host: { x: false }, other: undefined })).toBe(false)
    expect(hasBusyTerminal({ host: { x: false, y: true } })).toBe(true)
  })
})
