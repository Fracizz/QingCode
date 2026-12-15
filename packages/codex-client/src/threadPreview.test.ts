import { expect, it } from 'vitest'
import { projectThreadPreview, projectThreadRevealPages } from './threadPreview'

it('剩余 93 条时每次只追加 10 条，末批只显示余下的 3 条', () => {
  const threads = Array.from({ length: 98 }, (_, i) => i)
  for (let pages = 0; pages <= 10; pages++) {
    const count = Math.min(98, 5 + pages * 10)
    expect(projectThreadPreview(threads, 5, pages, -1)).toEqual({
      shown: threads.slice(0, count), remaining: 98 - count, canCollapse: pages > 0,
    })
  }
})

it('当前对话跨批次占用一个名额，进入正常范围后不重复', () => {
  const threads = Array.from({ length: 20 }, (_, i) => i)
  const preview = (pages: number) => projectThreadPreview(threads, 2, pages, 18)
  expect(preview(0)).toEqual({ shown: [0, 18], remaining: 18, canCollapse: false })
  expect(preview(1)).toEqual({ shown: [...threads.slice(0, 11), 18], remaining: 8, canCollapse: true })
  expect(projectThreadPreview(threads, 2, 1, 9).shown).toEqual(threads.slice(0, 12))
  expect(preview(2)).toEqual({ shown: threads, remaining: 0, canCollapse: true })
})

it('定位当前项不展开，定位被当前项替换的行时补足页数', () => {
  expect(projectThreadRevealPages(5, 18, 18)).toBe(0)
  expect(projectThreadRevealPages(5, 3, 18)).toBe(0)
  expect(projectThreadRevealPages(5, 4, 18)).toBe(1)
  expect(projectThreadRevealPages(5, 14, 18)).toBe(2)
  expect(projectThreadRevealPages(5, 14, 2)).toBe(1)
})
