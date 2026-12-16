// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useCalmWarning } from './calmWarning'

it('锁屏期间不计时，回到前台重新等待，锁屏前的提示不再沿用', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.createElement('div')
  const root = createRoot(host)
  function Probe({ warning, since, connected = true }: { warning: string | null; since: number | null; connected?: boolean }) {
    return <>{useCalmWarning(warning, connected, since)}</>
  }
  const show = (warning: string | null, since: number | null, connected?: boolean) =>
    act(() => root.render(<Probe warning={warning} since={since} connected={connected} />))
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  try {
    await show('断网', 0)
    await wait(5_000)
    expect(host.textContent).toBe('断网')
    await show('断网', null)
    expect(host.textContent).toBe('')
    await wait(60_000)
    expect(host.textContent).toBe('')
    await show('断网', 1)
    expect(host.textContent).toBe('')
    await wait(4_999)
    expect(host.textContent).toBe('')
    await wait(1)
    expect(host.textContent).toBe('断网')
    // 页面挂起时漏掉进后台的通知，只看到新的前台时间，也要重新等待。
    await show('断网', 2)
    expect(host.textContent).toBe('')
    await show(null, 2)
    await wait(10_000)
    expect(host.textContent).toBe('')
    // 启动后还没连上过时较快提示。
    await show('断网', 2, false)
    await wait(1_500)
    expect(host.textContent).toBe('断网')
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
