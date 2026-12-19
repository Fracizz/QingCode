import { describe, expect, it } from 'vitest'
import { dimColor, parseScrim } from './windowChrome'

describe('windowChrome', () => {
  it('按遮罩不透明度压暗颜色', () => {
    expect(dimColor('#f5f5f7', 0)).toBe('#f5f5f7')
    expect(dimColor('#f5f5f7', 0.6)).toBe('#626263')
    expect(dimColor('#141414', 0.6)).toBe('#080808')
    expect(dimColor('#f5f5f7', 1)).toBe('#000000')
  })

  it('非法的不透明度按没有遮罩处理', () => {
    expect(parseScrim(0.4)).toBe(0.4)
    for (const value of [undefined, '0.6', Number.NaN, -1, 2]) expect(parseScrim(value)).toBe(0)
  })
})
