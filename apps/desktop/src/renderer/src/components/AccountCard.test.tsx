// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AccountCard } from './AccountCard'

it('masks addresses by default, ignores replies for the previous host, and clears signed-out accounts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const clear = vi.fn()
  const open = vi.fn()
  let finish!: (value: unknown) => void
  const query = vi.fn().mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce({ status: 'loggedIn', email: 'anna@example.test', plan: 'Max', organization: 'Studio' })
    .mockResolvedValueOnce({ status: 'required' })
  const show = (title: string) => act(async () => root.render(
    <AccountCard key={title} cacheKey={title} title={title} agent="claude" ready revision={0} open={open}
      query={query} refreshQuota={vi.fn()} clear={clear} />))
  try {
    await show('first')
    await show('second')
    await act(async () => finish({ status: 'loggedIn', email: 'wrong@example.test' }))
    expect(host.innerHTML).not.toContain('wrong@example.test')
    expect(host.innerHTML).not.toContain('anna@example.test')
    expect(host.textContent).toContain('a***@example.test')
    expect(host.textContent).toContain('Studio')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="显示邮箱"]')!.click())
    expect(host.textContent).toContain('anna@example.test')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新账户"]')!.click())
    expect(query).toHaveBeenLastCalledWith(true, undefined)
    expect(clear).toHaveBeenCalledTimes(1)
    expect(host.textContent).not.toContain('example.test')
    expect(host.textContent).toContain('前往登录')
    expect(open).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('reuses the account between visits, rechecks quietly when stale, and forces only on request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 })
  const host = document.createElement('div')
  const anna = { status: 'loggedIn', email: 'anna@example.test' }
  const query = vi.fn(async (): Promise<unknown> => anna)
  let root = createRoot(host)
  const show = (revision = 0, cacheKey = 'reuse') => act(async () => root.render(
    <AccountCard cacheKey={cacheKey} title="host" agent="claude" ready revision={revision} open={vi.fn()}
      query={query} refreshQuota={vi.fn()} clear={vi.fn()} />))
  const reopen = async (revision = 0, cacheKey = 'reuse') => {
    await act(async () => root.unmount())
    root = createRoot(host)
    await show(revision, cacheKey)
  }
  try {
    await show()
    expect(query).toHaveBeenLastCalledWith(false, undefined)
    // A revision left over from an earlier refresh must not force another query.
    await reopen(3)
    expect(query).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('a***@example.test')
    expect(host.textContent).toContain('切换账户')

    await show(4)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query).toHaveBeenLastCalledWith(true, undefined)

    vi.setSystemTime(1_000_000 + 6 * 60_000)
    let finish!: (value: unknown) => void
    query.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await reopen()
    expect(query).toHaveBeenCalledTimes(3)
    expect(host.textContent).toContain('a***@example.test')
    expect(host.textContent).not.toContain('检测中')
    await act(async () => finish({ status: 'unknown' }))
    expect(host.textContent).toContain('a***@example.test')

    query.mockResolvedValueOnce({ status: 'required' })
    await reopen()
    expect(host.textContent).toContain('前往登录')
    await reopen()
    expect(query).toHaveBeenCalledTimes(5)
    expect(host.textContent).toContain('a***@example.test')

    await reopen(0, 'other host')
    expect(query).toHaveBeenCalledTimes(6)
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
