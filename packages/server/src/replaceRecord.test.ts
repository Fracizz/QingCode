import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REPLACE_COOLDOWN_MS, readReplaceRecord, replaceCooling, writeReplaceRecord } from './replaceRecord'

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-replace-record-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('replaceRecord', () => {
  it('写入后可读回，损坏或缺失时返回 null', () => {
    expect(readReplaceRecord(dir)).toBeNull()
    writeReplaceRecord(dir, { from: '0.0.5+a', to: '0.0.5+b', at: 100 })
    expect(readReplaceRecord(dir)).toEqual({ from: '0.0.5+a', to: '0.0.5+b', at: 100 })
    fs.writeFileSync(path.join(dir, 'replaced.json'), '{')
    expect(readReplaceRecord(dir)).toBeNull()
  })

  it('仅在冷却期内且运行的正是刚换上的版本时冷却', () => {
    const record = { from: '0.0.5+a', to: '0.0.5+b', at: 1_000 }
    expect(replaceCooling(record, '0.0.5+b', 1_000 + REPLACE_COOLDOWN_MS - 1)).toBe(true)
    expect(replaceCooling(record, '0.0.5+b', 1_000 + REPLACE_COOLDOWN_MS)).toBe(false)
    expect(replaceCooling(record, '0.0.5+c', 1_001)).toBe(false)
    expect(replaceCooling(null, '0.0.5+b', 1_001)).toBe(false)
    // 时钟回拨时不因异常记录长期冷却。
    expect(replaceCooling(record, '0.0.5+b', 0)).toBe(false)
  })
})
