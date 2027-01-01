// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { HoldMenuButton } from './HoldMenu'

function touch(target: Element, type: string, y = 20) {
  const point = { identifier: 1, clientX: 80, clientY: y }
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
  target.dispatchEvent(event)
  return event
}

it('opens the row menu on hold but leaves the other buttons, taps and scrolls alone', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const onClick = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (disabled: boolean) => act(() => root.render(<div className="row">
    <p>text</p><button className="other" /><button className="qn-row-trigger" />
    <HoldMenuButton row=".row" disabled={disabled} onClick={onClick}>⋯</HoldMenuButton>
  </div>))
  const press = (selector: string, move?: number) => act(() => {
    const target = host.querySelector(selector)!
    touch(target, 'touchstart')
    if (move) touch(target, 'touchmove', move)
    vi.advanceTimersByTime(LONG_PRESS_MS)
    return touch(target, 'touchend')
  })
  try {
    await render(false)
    await press('.other')
    await press('p', 40)
    await act(() => { touch(host.querySelector('p')!, 'touchstart'); touch(host.querySelector('p')!, 'touchend'); vi.advanceTimersByTime(LONG_PRESS_MS) })
    expect(onClick).not.toHaveBeenCalled()
    await press('p')
    await press('.qn-row-trigger')
    expect(onClick).toHaveBeenCalledTimes(2)
    await render(true)
    await press('p')
    expect(onClick).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
