import { expect, it } from 'vitest'
import { composerHeightLayout, parseComposerHeight } from './composerHeight'

it('输入框整张卡片最多占对话区一半，空间不足时至少保留最小高度', () => {
  expect(composerHeightLayout(null, 56, 800, 48)).toEqual({ max: 352, height: null })
  expect(composerHeightLayout(900, 56, 800, 48)).toEqual({ max: 352, height: 352 })
  expect(composerHeightLayout(200, 56, 800, 48)).toEqual({ max: 352, height: 200 })
  expect(composerHeightLayout(10, 56, 800, 48)).toEqual({ max: 352, height: 56 })
  expect(composerHeightLayout(200, 56, 120, 48)).toEqual({ max: 56, height: 56 })
})

it('损坏的高度回落到自动高度', () => {
  expect(parseComposerHeight(240.4)).toBe(240)
  for (const value of [undefined, null, '240', NaN, Infinity, 0, -5]) expect(parseComposerHeight(value)).toBeNull()
})
