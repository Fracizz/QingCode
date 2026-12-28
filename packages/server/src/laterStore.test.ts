import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { LaterStore } from './laterStore'

let dir: string
let later: LaterStore
const emit = vi.fn()
const mark = vi.fn()
const start = () => new LaterStore(dir, emit, mark, vi.fn())
beforeEach(() => {
  vi.useFakeTimers()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-later-'))
  later = start()
})
afterEach(() => {
  later.close()
  vi.useRealTimers()
  vi.clearAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

it('uses the last change, cancels independently by agent and wakes only once', () => {
  later.set('pi', 'a', Date.now() + 500)
  later.set('pi', 'a', Date.now() + 1000)
  later.set('codex', 'a', Date.now() + 1000)
  later.set('codex', 'a', null)
  vi.advanceTimersByTime(600)
  expect(mark).not.toHaveBeenCalled()
  vi.advanceTimersByTime(400)
  expect(mark).toHaveBeenCalledExactlyOnceWith('pi', 'a')
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ later: [], revision: 5 }))
})
it('sweeps missed deadlines on restart and re-arms long waits', () => {
  later.set('claude', 'old', Date.now() + 1000)
  later.set('pi', 'future', Date.now() + 3e9)
  later.close()
  vi.advanceTimersByTime(2000)
  later = start()
  expect(mark).toHaveBeenCalledExactlyOnceWith('claude', 'old')
  expect(later.snapshot().later).toHaveLength(1)
  vi.advanceTimersByTime(3e9)
  expect(mark).toHaveBeenLastCalledWith('pi', 'future')
  expect(() => later.set('pi', 'x', Date.now() - 1)).toThrow()
})
