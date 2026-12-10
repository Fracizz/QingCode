import { expect, it } from 'vitest'
import { anyCardInView } from './pendingCards'

it('待处理卡片露出足够高度才算可见，矮卡片完整露出即可', () => {
  const viewport = { top: 100, bottom: 700 }
  expect(anyCardInView(viewport, [])).toBe(false)
  expect(anyCardInView(viewport, [{ top: 680, bottom: 980 }])).toBe(false)
  expect(anyCardInView(viewport, [{ top: 600, bottom: 900 }])).toBe(true)
  expect(anyCardInView(viewport, [{ top: -400, bottom: 120 }])).toBe(false)
  expect(anyCardInView(viewport, [{ top: 660, bottom: 690 }])).toBe(true)
  expect(anyCardInView(viewport, [{ top: 900, bottom: 1200 }, { top: 300, bottom: 500 }])).toBe(true)
})
