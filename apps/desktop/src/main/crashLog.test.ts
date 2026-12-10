import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CrashLog } from './crashLog'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qn-crash-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)

describe('CrashLog', () => {
  it('每行一条 JSON，按类型累计次数，目录不存在时自动创建', () => {
    const file = join(dir, 'logs', 'crash.log')
    const log = new CrashLog(file, undefined, () => Date.UTC(2026, 0, 2, 3, 4, 5))
    expect(log.record({ type: 'renderer', reason: 'crashed', exitCode: 11, action: 'reload' })).toBe(1)
    expect(log.record({ type: 'renderer', reason: 'oom', exitCode: 0 })).toBe(2)
    expect(log.record({ type: 'GPU', reason: 'launch-failed', exitCode: -1, name: 'GPU Process' })).toBe(1)
    expect(lines(file)).toEqual([
      { time: '2026-01-02T03:04:05.000Z', type: 'renderer', reason: 'crashed', exitCode: 11, count: 1, action: 'reload' },
      { time: '2026-01-02T03:04:05.000Z', type: 'renderer', reason: 'oom', exitCode: 0, count: 2 },
      { time: '2026-01-02T03:04:05.000Z', type: 'GPU', reason: 'launch-failed', exitCode: -1, count: 1, name: 'GPU Process' },
    ])
  })

  it('字段被截断并压成单行', () => {
    const file = join(dir, 'crash.log')
    new CrashLog(file).record({ type: 'x', reason: `a\nb${'c'.repeat(500)}` })
    const [entry] = lines(file)
    expect(String(entry?.reason)).not.toContain('\n')
    expect(String(entry?.reason).length).toBeLessThanOrEqual(80)
  })

  it('超过上限时轮转为 .1，只保留一份', () => {
    const file = join(dir, 'crash.log')
    const log = new CrashLog(file, 300)
    for (let i = 0; i < 12; i++) log.record({ type: 'backend', reason: `exit-${i}`, exitCode: i })
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(existsSync(`${file}.2`)).toBe(false)
    const newest = lines(file).at(-1)
    expect(newest?.reason).toBe('exit-11')
    expect(readFileSync(file, 'utf8').length).toBeLessThanOrEqual(300)
  })

  it('已有超限旧文件时先轮转再写入', () => {
    const file = join(dir, 'crash.log')
    writeFileSync(file, 'x'.repeat(2000))
    new CrashLog(file, 1000).record({ type: 'backend', reason: 'exit' })
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(2000))
    expect(lines(file)).toHaveLength(1)
  })

  it('目录不可写时不抛错', () => {
    // 把文件路径指到一个已存在的文件之下，mkdir 必然失败。
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, '')
    expect(() => new CrashLog(join(blocker, 'crash.log')).record({ type: 'x', reason: 'y' })).not.toThrow()
  })
})
