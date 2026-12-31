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
    <AccountCard key={title} title={title} agent="claude" ready revision={0} open={open}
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
