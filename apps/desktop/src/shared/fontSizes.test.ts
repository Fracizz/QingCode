import { describe, expect, it } from 'vitest'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION, resolveFontSizes } from './fontSizes'

describe('resolveFontSizes', () => {
  it('旧版本文件里等于旧默认值的项跟随新默认，主动改过的值保留', () => {
    const resolved = resolveFontSizes({
      chatFontSize: 14,
      composerFontSize: 18,
      editorFontSize: 12.5,
      terminalFontSize: 13,
    })
    expect(resolved).toEqual({
      ...DEFAULT_FONT_SIZES,
      composerFontSize: 18,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
  })

  it('当前版本文件里的值原样保留，即使恰好等于旧默认值', () => {
    expect(resolveFontSizes({ chatFontSize: 14, fontSizesVersion: FONT_SIZES_VERSION })).toEqual({
      ...DEFAULT_FONT_SIZES,
      chatFontSize: 14,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
  })

  it('版本 2 文件里的旧侧栏默认值跟随新默认，其他值保留', () => {
    expect(resolveFontSizes({ sidebarFontSize: 15, projectFontSize: 15, sessionFontSize: 13, chatFontSize: 14, fontSizesVersion: 2 })).toEqual({
      ...DEFAULT_FONT_SIZES,
      sessionFontSize: 13,
      chatFontSize: 14,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    expect(resolveFontSizes({ sidebarFontSize: 17, projectFontSize: 16, fontSizesVersion: 2 }))
      .toMatchObject({ sidebarFontSize: 17, projectFontSize: 16 })
  })

  it('缺失或非法的字号回退默认', () => {
    expect(resolveFontSizes({ uiFontSize: 21, chatFontSize: 100, editorFontSize: '13' })).toEqual({
      ...DEFAULT_FONT_SIZES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
  })

  it.each([10, 20])('保留界面字号边界 %i，并独立读取输入框字号', (uiFontSize) => {
    expect(resolveFontSizes({ uiFontSize, composerFontSize: 24 })).toMatchObject({
      uiFontSize,
      composerFontSize: 24,
    })
  })
})
