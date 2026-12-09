import { describe, expect, it } from 'vitest'
import { parseHexColor, terminalMinimumContrast, withAlpha } from './terminalAppearance'

describe('parseHexColor', () => {
  it('解析三位与六位十六进制', () => {
    expect(parseHexColor('#fff')).toEqual([255, 255, 255])
    expect(parseHexColor(' #262626 ')).toEqual([38, 38, 38])
  })

  it('其他写法返回 null', () => {
    expect(parseHexColor(undefined)).toBeNull()
    expect(parseHexColor('rgba(0, 0, 0, 0.5)')).toBeNull()
    expect(parseHexColor('#12345')).toBeNull()
  })
})

describe('withAlpha', () => {
  it('输出 rgba', () => {
    expect(withAlpha('#d7d7d7', 0.45)).toBe('rgba(215, 215, 215, 0.45)')
  })

  it('无法解析时交还 undefined，沿用 xterm 默认', () => {
    expect(withAlpha('', 0.5)).toBeUndefined()
  })
})

describe('terminalMinimumContrast', () => {
  it('浅色底 4.5，深色底 3', () => {
    expect(terminalMinimumContrast('#ffffff')).toBe(4.5)
    expect(terminalMinimumContrast('#181818')).toBe(3)
    expect(terminalMinimumContrast('#262626')).toBe(3)
  })

  it('读不到底色时不调整', () => {
    expect(terminalMinimumContrast(undefined)).toBe(1)
  })
})
