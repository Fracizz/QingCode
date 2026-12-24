import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REPLACE_LOCK_STALE_MS, tryAcquireReplaceLock } from './replaceLock'

let dir = ''
const lockFile = () => path.join(dir, 'replace.lock')

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-replace-lock-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('tryAcquireReplaceLock', () => {
  it('同一时间只有一个持有者，释放后可再获取', () => {
    const first = tryAcquireReplaceLock(dir, { pid: 1, isAlive: () => true })
    expect(first).not.toBeNull()
    expect(tryAcquireReplaceLock(dir, { pid: 2, isAlive: () => true })).toBeNull()
    first?.release()
    expect(fs.existsSync(lockFile())).toBe(false)
    expect(tryAcquireReplaceLock(dir, { pid: 2, isAlive: () => true })).not.toBeNull()
  })

  it('持有者已退出或超时的锁可接管', () => {
    tryAcquireReplaceLock(dir, { pid: 1, now: () => 1_000 })
    expect(tryAcquireReplaceLock(dir, { pid: 2, now: () => 2_000, isAlive: () => false })).not.toBeNull()

    fs.rmSync(lockFile())
    tryAcquireReplaceLock(dir, { pid: 3, now: () => 0 })
    expect(tryAcquireReplaceLock(dir, { pid: 4, now: () => REPLACE_LOCK_STALE_MS + 1_000, isAlive: () => true })).not.toBeNull()
  })

  it('被接管后旧持有者释放不会删除新锁', () => {
    const stale = tryAcquireReplaceLock(dir, { pid: 1, now: () => 0 })
    const fresh = tryAcquireReplaceLock(dir, { pid: 2, now: () => REPLACE_LOCK_STALE_MS + 1_000, isAlive: () => true })
    stale?.release()
    expect(fs.existsSync(lockFile())).toBe(true)
    fresh?.release()
    expect(fs.existsSync(lockFile())).toBe(false)
  })

  it('内容未写完的新锁不被误删', () => {
    fs.writeFileSync(lockFile(), '')
    expect(tryAcquireReplaceLock(dir, { pid: 1, now: () => Date.now() })).toBeNull()
    expect(tryAcquireReplaceLock(dir, { pid: 1, now: () => Date.now() + REPLACE_LOCK_STALE_MS + 1_000 })).not.toBeNull()
  })
})
