// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccountStatus } from '../../../shared/backendApi'
import { BackendCallError, call } from '../lib/backend'
import { JoinAccount, JoinRequestDialog } from './AccountJoin'

let changed: ((status: AccountStatus) => void) | undefined
vi.mock('../lib/backend', () => ({
  BackendCallError: class extends Error { constructor(readonly code: string, message: string) { super(message) } },
  call: vi.fn(),
  on: (_name: string, cb: (status: AccountStatus) => void) => {
    changed = cb
    return () => undefined
  },
  onBackendRestart: () => () => undefined,
}))

const empty: AccountStatus = { state: 'ready', machines: [], clients: [], candidates: [], pendingSync: 0 }
let host: HTMLElement
let root: Root
let replies: Record<string, (params: unknown) => unknown>
const calls = (method: string) => vi.mocked(call).mock.calls.filter(([name]) => name === method).map(([, params]) => params)
const button = (label: string) => Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
const click = (label: string) => act(async () => button(label)!.click())

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  replies = {}
  vi.mocked(call).mockImplementation((async (method: string, params: unknown) => replies[method]?.(params) ?? empty) as typeof call)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('新电脑自动申请，用户确认数字后才等待加入，取消时撤回', async () => {
  const onJoined = vi.fn()
  let finish!: (value: unknown) => void
  replies['account.requestJoin'] = () => ({ peers: [{ name: '公司电脑', code: '012345' }], expiresAt: Date.now() + 60_000 })
  replies['account.confirmJoin'] = () => new Promise((resolve) => { finish = resolve })
  await act(async () => root.render(<JoinAccount onJoined={onJoined} />))
  expect(host.textContent).toContain('公司电脑')
  expect(host.textContent).toContain('012 345')
  expect(calls('account.confirmJoin')).toEqual([])
  await click('数字一致，加入')
  expect(calls('account.confirmJoin')).toEqual([{ autostart: true }])
  expect(host.textContent).toContain('正在等待原来的电脑允许')
  expect(button('取消')).toBeTruthy()
  await act(async () => finish(empty))
  expect(onJoined).toHaveBeenCalledExactlyOnceWith(empty)
})

it('主动取消不报错，被拒绝时说明原因并可重新申请', async () => {
  replies['account.requestJoin'] = () => ({ peers: [{ name: 'PC', code: '111222' }], expiresAt: Date.now() + 60_000 })
  let fail!: (reason: Error) => void
  replies['account.confirmJoin'] = () => new Promise((_resolve, reject) => { fail = reject })
  await act(async () => root.render(<JoinAccount onJoined={vi.fn()} />))
  await click('数字一致，加入')
  await click('取消')
  expect(calls('account.cancelJoin')).toHaveLength(1)
  await act(async () => fail(new BackendCallError('cancelled', '已取消加入申请')))
  expect(host.textContent).not.toContain('已取消')
  await click('重新申请加入')
  await click('数字一致，加入')
  await act(async () => fail(new BackendCallError('forbidden', '对方电脑拒绝了加入申请')))
  expect(host.textContent).toContain('对方电脑拒绝了加入申请')
  expect(host.textContent).not.toContain('111 222')
})

it('已有电脑弹窗核对，默认焦点在拒绝，处理后显示下一份，撤回或过期自动关闭', async () => {
  vi.useFakeTimers()
  const notify = vi.fn()
  vi.stubGlobal('qn', { showChatNotification: notify })
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  const phone = { id: 'a', kind: 'phone' as const, name: 'Pixel', code: '123456', expiresAt: Date.now() + 60_000 }
  const laptop = { id: 'b', kind: 'desktop' as const, name: '家里电脑', code: '654321', expiresAt: Date.now() + 30_000 }
  await act(async () => root.render(<JoinRequestDialog />))
  expect(document.querySelector('[role="dialog"]')).toBeNull()

  replies['account.answerJoin'] = () => ({ ...empty, joinRequests: [laptop] })
  await act(async () => changed!({ ...empty, joinRequests: [phone, laptop] }))
  expect(document.body.textContent).toContain('「Pixel」申请加入账户')
  expect(document.body.textContent).toContain('123 456')
  expect(notify).toHaveBeenCalledTimes(1)
  expect(document.activeElement?.textContent).toBe('拒绝')
  await click('数字一致，允许')
  expect(calls('account.answerJoin')).toEqual([{ id: 'a', allow: true }])
  expect(document.body.textContent).toContain('「家里电脑」申请加入账户')

  await act(async () => { vi.advanceTimersByTime(30_000) })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => changed!({ ...empty, joinRequests: [phone] }))
  expect(document.body.textContent).toContain('Pixel')
  await act(async () => changed!(empty))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
