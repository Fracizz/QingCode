import { describe, expect, it } from 'vitest'
import { parseCpuInfoMhz, parseProcStat, parsePsDuration, parsePsProcesses, parseWindowsProcesses } from './processParse'

describe('parseWindowsProcesses', () => {
  it('解析数字列，跳过 pid ≤ 4 与坏行，100ns 换算毫秒', () => {
    const out = parseWindowsProcesses('0 0 8192 0 0\r\n4 0 100 5 0\r\n1234 800 1048576 20000000 133500000000000000\r\nbad line\r\n\r\n')
    expect(out).toEqual([{ pid: 1234, ppid: 800, memory: 1048576, cpuMs: 2000, startMs: 13_350_000_000_000 }])
  })
})

describe('parseCpuInfoMhz', () => {
  it('取各核心频率，没有频率行时为空', () => {
    expect(parseCpuInfoMhz('processor\t: 0\ncpu MHz\t\t: 2494.140\n\nprocessor\t: 1\ncpu MHz\t\t: 2600.000\n')).toEqual([2494.14, 2600])
    expect(parseCpuInfoMhz('processor\t: 0\nBogoMIPS\t: 50.00\n')).toEqual([])
  })
})

describe('parseProcStat', () => {
  it('comm 含空格与括号时仍按最后一个 ) 之后切字段', () => {
    const text = '123 (my (odd) proc) S 45 123 123 0 -1 4194560 100 0 0 0 150 50 0 0 20 0 1 0 5000 1000000 300 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0'
    expect(parseProcStat(text, 4096)).toEqual({
      pid: 123, ppid: 45, cpuMs: 2000, memory: 300 * 4096, startMs: 50_000,
    })
  })
  it('标出等待回收的僵尸进程', () => {
    const text = '123 (codex) Z 45 123 123 0 -1 4194560 100 0 0 0 150 50 0 0 20 0 1 0 5000 0 0 0'
    expect(parseProcStat(text, 4096)).toMatchObject({ pid: 123, zombie: true })
  })
  it('残缺内容返回 null', () => {
    expect(parseProcStat('garbage', 4096)).toBeNull()
    expect(parseProcStat('1 (x) S', 4096)).toBeNull()
  })
})

describe('parsePsDuration / parsePsProcesses', () => {
  it('支持 mm:ss.ff、hh:mm:ss 与 dd-hh:mm:ss', () => {
    expect(parsePsDuration('0:01.50')).toBe(1_500)
    expect(parsePsDuration('01:02:03')).toBe(3_723_000)
    expect(parsePsDuration('2-00:00:10')).toBe(2 * 86_400_000 + 10_000)
    expect(parsePsDuration('abc')).toBeNull()
  })
  it('rss 为 KiB，启动时刻由 etime 反推', () => {
    const out = parsePsProcesses('  101     1   0:02.00  2048  01:00\nbroken\n', 1_000_000)
    expect(out).toEqual([{ pid: 101, ppid: 1, cpuMs: 2_000, memory: 2048 * 1024, startMs: 940_000 }])
  })
})
