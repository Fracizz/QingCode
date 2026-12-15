import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ContextWindowStore, defaultAutoCompactWindow, defaultModelWindow, inferAutoCompactWindow, modelKey, parseContextWindowRecord, resultModelWindow } from './contextWindows'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('Claude 自动压缩窗口', () => {
  it('从状态栏百分比反推，算回的百分比与 CLI 一致', () => {
    expect(inferAutoCompactWindow(265_200, 66, 1_000_000)).toBe(400_000)
    expect(inferAutoCompactWindow(265_200, 27, 1_000_000)).toBe(1_000_000)
    for (const window of [200_000, 400_000, 455_000, 500_000, 1_000_000]) {
      let inferred: number | undefined
      for (let tokens = 20_000; tokens < window * 0.99; tokens += 7_777) {
        const percent = Math.round(tokens / window * 100)
        inferred = inferAutoCompactWindow(tokens, percent, 1_000_000, inferred) ?? undefined
        expect(Math.round(tokens / inferred! * 100)).toBe(percent)
      }
      expect(inferred).toBe(window)
    }
  })

  it('沿用仍然相符的上次结果，0% 和封顶值不反推', () => {
    expect(inferAutoCompactWindow(20_000, 4, 1_000_000)).toBe(500_000)
    expect(inferAutoCompactWindow(20_000, 4, 1_000_000, 455_000)).toBe(455_000)
    expect(inferAutoCompactWindow(1_000, 0, 1_000_000)).toBeNull()
    expect(inferAutoCompactWindow(500_000, 100, 1_000_000)).toBeNull()
  })

  it('没有读数时只对默认 400K 的 1M 模型估算，已超过时不猜', () => {
    expect(defaultAutoCompactWindow('claude-opus-5-5', 1_000_000, 265_200)).toBe(400_000)
    expect(defaultAutoCompactWindow('claude-haiku-5-5-20261001', 1_000_000, 1)).toBe(400_000)
    expect(defaultAutoCompactWindow('claude-opus-5-5', 1_000_000, 400_001)).toBeUndefined()
    expect(defaultAutoCompactWindow('claude-sonnet-4-6', 1_000_000, 1)).toBeUndefined()
    expect(defaultAutoCompactWindow('claude-sonnet-5', 200_000, 1)).toBeUndefined()
    expect(defaultAutoCompactWindow('custom', null, 1)).toBeUndefined()
  })
})

describe('Claude 上下文窗口记录', () => {
  it('从 result.modelUsage 取窗口最大的主模型，优先规范模型名', () => {
    expect(resultModelWindow({ modelUsage: {
      'claude-haiku-5': { contextWindow: 200_000 },
      'claude-opus-5-5[1m]': { contextWindow: 1_000_000, canonicalModel: 'claude-opus-5-5' },
    } })).toEqual({ model: 'claude-opus-5-5', window: 1_000_000 })
    expect(resultModelWindow({ modelUsage: { x: { contextWindow: 0 } } })).toBeNull()
    expect(resultModelWindow({})).toBeNull()
  })

  it('模型名去掉 [1m] 后缀并忽略占位模型', () => {
    expect(modelKey('Claude-Sonnet-5-5[1m]')).toBe('claude-sonnet-5-5')
    expect(modelKey('<synthetic>')).toBeNull()
    expect(modelKey(null)).toBeNull()
  })

  it('先按会话、再按模型查找，并在重启后从状态目录读回', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-ctx-'))
    dirs.push(dir)
    const store = new ContextWindowStore(dir, () => undefined)
    store.record('s1', 'claude-opus-5-5', 1_000_000)
    store.record('s2', null, 200_000)
    const reopened = new ContextWindowStore(dir, () => undefined)
    expect(reopened.lookup('s1', null)).toBe(1_000_000)
    expect(reopened.lookup('s2', 'claude-opus-5-5')).toBe(200_000)
    expect(reopened.lookup('cli-only', 'claude-opus-5-5')).toBe(1_000_000)
    expect(reopened.lookup('cli-only', 'claude-haiku-5')).toBeNull()
  })

  it('没学到窗口时按内置清单兜底，学到的优先', () => {
    const store = new ContextWindowStore(undefined, () => undefined)
    expect(store.lookup('fresh', 'claude-sonnet-5-5')).toBe(1_000_000)
    expect(store.lookup('fresh', 'claude-haiku-4-5-20251001')).toBe(200_000)
    store.record('learned', 'claude-sonnet-5-5', 200_000)
    expect(store.lookup('learned', 'claude-sonnet-5-5')).toBe(200_000)
  })

  it('有两档窗口的模型读数超过 200K 时按 1M 算，未知模型不猜', () => {
    expect(defaultModelWindow('claude-opus-4-8', 150_000)).toBe(200_000)
    expect(defaultModelWindow('claude-opus-4-8', 350_000)).toBe(1_000_000)
    expect(defaultModelWindow('claude-opus-4-8[1m]')).toBe(1_000_000)
    expect(defaultModelWindow('claude-haiku-5')).toBeNull()
    expect(defaultModelWindow('<synthetic>')).toBeNull()
    expect(defaultModelWindow(null)).toBeNull()
  })

  it('损坏的记录按空表处理', () => {
    expect(parseContextWindowRecord({ sessions: { a: 'x', b: 5 }, models: null })).toEqual({ sessions: { b: 5 }, models: {} })
    expect(parseContextWindowRecord('bad')).toEqual({ sessions: {}, models: {} })
  })
})
