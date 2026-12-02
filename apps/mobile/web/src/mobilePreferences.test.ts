import { expect, it } from 'vitest'
import { parseChatSidebarWidth, parseImageCompression, parseSessionPreviewCount, parseTheme } from './mobilePreferences'

it('默认显示 6 个会话，旧设置和无效数量回到默认值', () => {
  expect(parseSessionPreviewCount(1)).toBe(1)
  expect(parseSessionPreviewCount(10)).toBe(10)
  for (const invalid of [undefined, 0, 11, 6.5, '10']) {
    expect(parseSessionPreviewCount(invalid)).toBe(6)
  }
})

it('图片压缩只有高、中、低三档，缺省或未知值回到中档', () => {
  expect(parseImageCompression('high')).toBe('high')
  expect(parseImageCompression('low')).toBe('low')
  expect(parseImageCompression(undefined)).toBe('medium')
  expect(parseImageCompression('max')).toBe('medium')
})

it('主题与电脑版一致只有深色、灰色、浅色，旧值迁移到对应主题', () => {
  expect(parseTheme('dark')).toBe('dark')
  expect(parseTheme('gray')).toBe('gray')
  expect(parseTheme('light')).toBe('light')
  // 旧版「石墨灰」并入灰色，「跟随系统」和未知值回到默认深色。
  expect(parseTheme('graphite')).toBe('gray')
  expect(parseTheme('system')).toBe('dark')
  expect(parseTheme('olive')).toBe('dark')
  expect(parseTheme(undefined)).toBe('dark')
})

it('左栏宽度默认 300，超出允许范围时限制在 240 到 400', () => {
  for (const invalid of [undefined, '320', NaN, Infinity]) expect(parseChatSidebarWidth(invalid)).toBe(300)
  expect(parseChatSidebarWidth(100)).toBe(240)
  expect(parseChatSidebarWidth(520)).toBe(400)
  expect(parseChatSidebarWidth(320.4)).toBe(320)
})
