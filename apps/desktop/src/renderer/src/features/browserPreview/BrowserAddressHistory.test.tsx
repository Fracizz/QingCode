// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useDock } from '../../store/dock'
import { openBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { BrowserAddressHistory, useBrowserAddressHistory } from './BrowserAddressHistory'

it('只保留最近 100 条地址，按目标筛选，清空后重开也没有记录', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const key = 'qn.browser.address-history'
  const original = localStorage.getItem(key)
  localStorage.setItem(key, JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ target: 'ssh', url: `https://dev.test/${index}` }))))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const choose = vi.fn()
  function Harness({ target, query }: { target: string; query: string }) {
    const history = useBrowserAddressHistory(target)
    const [open, setOpen] = useState(true)
    return <TooltipProvider>
      <button onClick={() => history.remember('https://dev.test/new?token=discarded')}>record</button>
      <BrowserAddressHistory open={open} disabled={false} history={history} query={query} onToggle={setOpen} onChoose={choose} />
    </TooltipProvider>
  }
  const render = (target: string, query = '') => act(() => root.render(<Harness key={target} target={target} query={query} />))
  try {
    await render('local')
    expect(container.querySelectorAll('li')).toHaveLength(0)
    await act(() => container.querySelector('button')!.click())
    expect(container.querySelector('li')?.textContent).toBe('https://dev.test/new')
    const stored = JSON.parse(localStorage.getItem(key)!)
    expect(stored).toHaveLength(100)
    expect(stored.at(-1).url).toBe('https://dev.test/98')
    await render('ssh', '/98')
    const match = container.querySelector('li button') as HTMLButtonElement
    await act(() => match.click())
    expect(choose).toHaveBeenCalledExactlyOnceWith('https://dev.test/98')
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="清空地址历史"]')!.click())
    expect(localStorage.getItem(key)).toBeNull()
    await render('local')
    expect(container.querySelectorAll('li')).toHaveLength(0)
  } finally {
    await act(() => root.unmount())
    container.remove()
    if (original === null) localStorage.removeItem(key)
    else localStorage.setItem(key, original)
    vi.unstubAllGlobals()
  }
})

it('从应用打开的地址进入来源目标的历史', () => {
  const key = 'qn.browser.address-history'
  const stored = localStorage.getItem(key)
  const dock = useDock.getState()
  const preview = useBrowserPreview.getState()
  try {
    localStorage.removeItem(key)
    openBrowserPreview('local', '/workspace', 'http://localhost:5173/login?redirect=/#private', { targetId: 'ssh', cwd: '/remote' })
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ target: 'ssh', url: 'http://localhost:5173/login' }])
    expect(useBrowserPreview.getState().request?.initialUrl).toBe('http://localhost:5173/login?redirect=/#private')
  } finally {
    useBrowserPreview.setState(preview, true)
    useDock.setState(dock, true)
    if (stored === null) localStorage.removeItem(key)
    else localStorage.setItem(key, stored)
  }
})
