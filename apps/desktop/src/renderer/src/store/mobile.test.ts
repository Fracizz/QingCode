import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MobileSettings } from '../../../shared/backendApi'
import { useMobile } from './mobile'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../lib/backend', async (importOriginal) => ({ ...await importOriginal<object>(), call }))

const settings: MobileSettings = {
  enabled: true,
  running: true,
  port: 38500,
  hasPassword: true,
  lanAddresses: [],
  publicAddresses: [],
  fingerprint: 'a'.repeat(64),
}

beforeEach(() => {
  vi.useFakeTimers()
  call.mockReset()
  useMobile.setState(useMobile.getInitialState())
})

afterEach(() => {
  useMobile.getState().dismissNotice()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('保存成功提示在 3 秒后关闭，重复保存会重新计时', async () => {
  call.mockResolvedValue(settings)
  await useMobile.getState().save({ enabled: true })
  vi.advanceTimersByTime(2000)
  await useMobile.getState().save({ enabled: true })
  vi.advanceTimersByTime(2999)
  expect(useMobile.getState().notice).toBe('设置已保存')
  vi.advanceTimersByTime(1)
  expect(useMobile.getState().notice).toBeNull()
})

it('设备撤销提示可自动关闭，也可手动取消计时', async () => {
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce([])
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce([])
  await useMobile.getState().revoke('device')
  expect(useMobile.getState().notice).toBe('设备已撤销')
  vi.advanceTimersByTime(3000)
  expect(useMobile.getState().notice).toBeNull()

  await useMobile.getState().revoke('device')
  useMobile.getState().dismissNotice()
  expect(useMobile.getState().notice).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it('配对密码和证书重配提醒会保留，旧提示的计时不会将其清除', async () => {
  call.mockResolvedValueOnce(settings).mockResolvedValueOnce({ text: '连接信息' })
    .mockResolvedValueOnce({ fingerprint: 'b'.repeat(64) }).mockResolvedValueOnce([])
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })

  await useMobile.getState().save({ enabled: true })
  await useMobile.getState().copyInfo('localhost:38500')
  vi.advanceTimersByTime(3000)
  expect(useMobile.getState().notice).toContain('含配对密码')

  await useMobile.getState().regenerate()
  vi.advanceTimersByTime(3000)
  expect(useMobile.getState().notice).toContain('请从电脑重新复制连接信息')
})
