import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LAYOUT,
  MAIN_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDE_CHAT_DEFAULT_WIDTH,
  clampSidebarWidth,
  parseLayoutPrefs,
  sideChatLayout,
  windowControlsSide,
} from './layout'

describe('clampSidebarWidth', () => {
  it('限制在最小与最大宽度之间', () => {
    expect(clampSidebarWidth(100)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX_WIDTH)
    expect(clampSidebarWidth(300.4)).toBe(300)
  })

  it('窄窗口时给主区留出最小宽度', () => {
    expect(clampSidebarWidth(400, 800)).toBe(800 - MAIN_MIN_WIDTH)
  })

  it('窗口极窄时仍不低于最小宽度', () => {
    expect(clampSidebarWidth(400, 500)).toBe(SIDEBAR_MIN_WIDTH)
  })

  it('非法数值回落到默认宽度', () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH)
  })
})

describe('sideChatLayout', () => {
  it('并排时主聊至少保留 384 px，侧聊不超过可用宽度的四分之三', () => {
    expect(sideChatLayout(SIDE_CHAT_DEFAULT_WIDTH, 1101)).toEqual({ docked: true, min: 240, max: 717, width: 600 })
    expect(sideChatLayout(100, 1600).width).toBe(240)
    expect(sideChatLayout(1600, 1600).width).toBe(1200)
    expect(sideChatLayout(1600, 2400).width).toBe(1600)
    expect(sideChatLayout(SIDE_CHAT_DEFAULT_WIDTH, 640)).toEqual({ docked: true, min: 240, max: 256, width: 256 })
    // 1280 和 1366 宽的窗口同时展开左栏与工具面板。
    for (const viewport of [1280, 1366]) {
      const available = viewport - 288 - 280
      expect(sideChatLayout(600, available).width).toBe(available - 384)
    }
  })

  it('窄工作区用浮层，并在空间继续缩小时缩小面板', () => {
    expect(sideChatLayout(600, 620)).toEqual({ docked: false, min: 240, max: 465, width: 465 })
    expect(sideChatLayout(600, 260)).toEqual({ docked: false, min: 195, max: 195, width: 195 })
  })
})

describe('parseLayoutPrefs', () => {
  it('空值与损坏 JSON 使用默认', () => {
    expect(parseLayoutPrefs(null)).toEqual(DEFAULT_LAYOUT)
    expect(parseLayoutPrefs('{oops')).toEqual(DEFAULT_LAYOUT)
  })

  it('旧布局保留侧栏偏好，聊天宽度使用默认值', () => {
    expect(parseLayoutPrefs('{"sidebarWidth":9999,"sidebarCollapsed":true}')).toEqual({
      sidebarWidth: SIDEBAR_MAX_WIDTH,
      sidebarCollapsed: true,
      chatWidth: 'default',
      turnDeliveryCollapsed: false,
      composerHeight: null,
      sideComposerHeight: null,
    })
  })

  it('读取已保存的宽屏和全屏偏好', () => {
    expect(parseLayoutPrefs('{"chatWidth":"wide"}')).toEqual({ ...DEFAULT_LAYOUT, chatWidth: 'wide' })
    expect(parseLayoutPrefs('{"chatWidth":"full"}')).toEqual({ ...DEFAULT_LAYOUT, chatWidth: 'full' })
    expect(parseLayoutPrefs('{"turnDeliveryCollapsed":true}')).toEqual({ ...DEFAULT_LAYOUT, turnDeliveryCollapsed: true })
  })

  it('主聊和侧聊的输入框高度分别恢复', () => {
    expect(parseLayoutPrefs('{"composerHeight":240,"sideComposerHeight":"高"}')).toEqual({ ...DEFAULT_LAYOUT, composerHeight: 240 })
  })

  it('字段类型不对时逐项回落', () => {
    expect(parseLayoutPrefs('{"sidebarWidth":"wide","sidebarCollapsed":"yes","chatWidth":true}')).toEqual(DEFAULT_LAYOUT)
  })
})

describe('windowControlsSide', () => {
  it('macOS 在左，其他平台在右', () => {
    expect(windowControlsSide('darwin')).toBe('left')
    expect(windowControlsSide('win32')).toBe('right')
    expect(windowControlsSide(undefined)).toBe('right')
  })
})
