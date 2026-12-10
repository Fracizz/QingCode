import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { raiseInteractivePriority } from './processPriority'

describe('raiseInteractivePriority', () => {
  it('Windows 上把进程调到高于正常', () => {
    const set = vi.fn()
    expect(raiseInteractivePriority(42, 'win32', set)).toBe(true)
    expect(set).toHaveBeenCalledWith(42, os.constants.priority.PRIORITY_ABOVE_NORMAL)
  })

  it('非 Windows 或没有 pid 时不调整', () => {
    const set = vi.fn()
    expect(raiseInteractivePriority(42, 'linux', set)).toBe(false)
    expect(raiseInteractivePriority(undefined, 'win32', set)).toBe(false)
    expect(set).not.toHaveBeenCalled()
  })

  it('调整失败不抛错', () => {
    const set = vi.fn(() => { throw new Error('EACCES') })
    expect(raiseInteractivePriority(42, 'win32', set)).toBe(false)
  })
})
