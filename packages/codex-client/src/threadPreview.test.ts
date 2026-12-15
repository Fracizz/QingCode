import { expect, it } from 'vitest'
import { projectThreadPreview } from './threadPreview'

it('剩余 93 条时每次只追加 10 条，末批只显示余下的 3 条', () => {
  const threads = Array.from({ length: 98 }, (_, i) => i)
  for (let pages = 0; pages <= 10; pages++) {
    const count = Math.min(98, 5 + pages * 10)
    expect(projectThreadPreview(threads, 5, pages, -1)).toEqual({
      shown: threads.slice(0, count), remaining: 98 - count, canCollapse: pages > 0,
    })
  }
})

it('当前对话和终端入口跨批次保持可见且不重复', () => {
  const threads = Array.from({ length: 20 }, (_, i) => i)
  const preview = (pages: number) => projectThreadPreview(threads, 2, pages, 18, (i) => [5, 18, 19].includes(i))
  expect(preview(0)).toEqual({ shown: [0, 5, 18, 19], remaining: 16, canCollapse: false })
  expect(preview(1)).toEqual({ shown: [...threads.slice(0, 12), 18, 19], remaining: 6, canCollapse: true })
  expect(preview(2)).toEqual({ shown: threads, remaining: 0, canCollapse: true })
})
