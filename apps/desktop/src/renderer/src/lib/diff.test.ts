import { describe, expect, it } from 'vitest'
import { isAtBottom, lineCount, tailLines } from './diff'

describe('输出与滚动', () => {
  it('只保留末尾 N 行并兼容 CRLF', () => {
    expect(tailLines('a\nb\nc\n', 2)).toBe('b\nc')
    expect(tailLines('a\r\nb\r\n', 2)).toBe('a\nb')
    expect(tailLines('', 2)).toBe('')
    expect(tailLines('a\nb', 0)).toBe('a\nb')
    expect(lineCount('a\nb\n')).toBe(2)
  })

  it('判断滚动是否贴近底部', () => {
    expect(isAtBottom(952, 1000, 100)).toBe(true)
    expect(isAtBottom(900, 1000, 100)).toBe(true)
    expect(isAtBottom(500, 1000, 100)).toBe(false)
    expect(isAtBottom(0, 100, 100, 0)).toBe(true)
  })
})
