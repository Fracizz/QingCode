// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mobilePreferencesKey, readInitialTheme } from './initialTheme'
import { useMobilePreferences } from './mobilePreferences'
import { startSplash } from './startupSplash'
import { useApp } from './store'

const preferences = useMobilePreferences.getState()
const app = useApp.getState()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  useApp.setState({ booting: true })
  document.body.innerHTML = '<div id="qn-splash"><div class="qn-splash-status"></div></div><div id="root" inert></div>'
})

afterEach(() => {
  useApp.setState(app)
  useMobilePreferences.setState(preferences)
  document.body.replaceChildren()
  delete document.documentElement.dataset.theme
  document.documentElement.removeAttribute('data-reduce-motion')
  window.localStorage.removeItem(mobilePreferencesKey)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([
  ['light', true, true, 'dark'],
  ['light', true, false, 'light'],
  ['light', false, true, 'light'],
  ['gray', false, false, 'gray'],
] as const)('启动主题 %s，跟随深色 %s，系统深色 %s 时使用 %s', (theme, followSystemDark, dark, expected) => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: dark && query === '(prefers-color-scheme: dark)' }))
  window.localStorage.setItem(mobilePreferencesKey, JSON.stringify({ theme, followSystemDark }))
  expect(readInitialTheme()).toBe(expected)
})

it.each([
  ['light', true, true, 'light'],
  ['gray', true, true, 'gray'],
  ['light', true, false, 'dark'],
  ['light', false, false, 'light'],
] as const)('WebView 媒体查询与 Android 相反时，%s 跟随深色 %s，系统浅色 %s 首帧用 %s', (theme, followSystemDark, light, expected) => {
  vi.stubGlobal('QnNative', { systemLight: () => light })
  vi.stubGlobal('matchMedia', () => ({ matches: light }))
  window.localStorage.setItem(mobilePreferencesKey, JSON.stringify({ theme, followSystemDark }))
  expect(readInitialTheme()).toBe(expected)
})

it('本地数据就绪即允许操作，进场页同时淡出', () => {
  const splash = document.getElementById('qn-splash')!
  const root = document.getElementById('root')!
  startSplash(root)
  expect(splash.textContent).toBe('正在启动')
  expect(root.hasAttribute('inert')).toBe(true)
  vi.advanceTimersByTime(200)
  useApp.setState({ booting: false })
  expect(splash.textContent).toBe('准备就绪')
  expect(splash.hasAttribute('data-ready')).toBe(true)
  expect(splash.hasAttribute('data-leaving')).toBe(true)
  expect(root.hasAttribute('inert')).toBe(false)
  vi.advanceTimersByTime(749)
  expect(splash.isConnected).toBe(true)
  vi.advanceTimersByTime(1)
  expect(splash.isConnected).toBe(false)
  expect(root.hasAttribute('inert')).toBe(false)
})

it('本地数据一直未就绪时，超时后淡出且不显示就绪', () => {
  const splash = document.getElementById('qn-splash')!
  startSplash(document.getElementById('root')!)
  vi.advanceTimersByTime(7999)
  expect(splash.hasAttribute('data-leaving')).toBe(false)
  vi.advanceTimersByTime(1)
  expect(splash.hasAttribute('data-ready')).toBe(false)
  expect(splash.hasAttribute('data-leaving')).toBe(true)
  expect(document.getElementById('root')?.hasAttribute('inert')).toBe(false)
  vi.advanceTimersByTime(750)
})

it('减少动效时在就绪后立即开始 500 毫秒淡出', () => {
  useMobilePreferences.setState({ reduceMotion: true })
  const splash = document.getElementById('qn-splash')!
  const root = document.getElementById('root')!
  startSplash(root)
  useApp.setState({ booting: false })
  expect(splash.hasAttribute('data-leaving')).toBe(true)
  expect(root.hasAttribute('inert')).toBe(false)
  vi.advanceTimersByTime(499)
  expect(splash.isConnected).toBe(true)
  vi.advanceTimersByTime(1)
  expect(splash.isConnected).toBe(false)
})
