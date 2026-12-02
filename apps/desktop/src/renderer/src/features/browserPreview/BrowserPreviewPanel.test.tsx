// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { BrowserPreviewApi, BrowserPreviewEvent } from '../../../../shared/browserPreview'
import { TooltipProvider } from '../../components/primitives'
import { BrowserPreviewPanel } from './BrowserPreviewPanel'

it('预览保留目标地址，批注只能加入选取时的草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(480, 90, 420, 400))
  let handleEvent: ((event: BrowserPreviewEvent) => void) | undefined
  const api = {
    open: vi.fn<BrowserPreviewApi['open']>().mockResolvedValue(true),
    setBounds: vi.fn<BrowserPreviewApi['setBounds']>().mockResolvedValue(undefined),
    setSelecting: vi.fn<BrowserPreviewApi['setSelecting']>().mockResolvedValue(true),
    reload: vi.fn<BrowserPreviewApi['reload']>().mockResolvedValue(undefined),
    close: vi.fn<BrowserPreviewApi['close']>().mockResolvedValue(undefined),
    onEvent: (listener) => { handleEvent = listener; return () => { handleEvent = undefined } },
  } satisfies BrowserPreviewApi
  vi.stubGlobal('qn', { browserPreview: api })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const add = vi.fn().mockReturnValue(true)
  const release = vi.fn()
  const resolve = vi.fn(async () => ({ url: 'http://127.0.0.1:45678/', restrictOrigin: true, release }))
  const render = (draftKey: string, suspended = false) => act(() => root.render(<TooltipProvider>
    <BrowserPreviewPanel scopeKey="project" draftKey={draftKey} initialUrl="5173" suspended={suspended}
      resolveUrl={resolve} onAddAnnotation={add} />
  </TooltipProvider>))
  const control = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const confirm = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '添加到对话草稿')!

  try {
    await render('first')
    const [owner] = api.open.mock.calls[0]!
    expect(resolve).toHaveBeenCalledOnce()
    expect(resolve).toHaveBeenCalledWith('http://localhost:5173/')
    expect(api.open).toHaveBeenCalledWith(owner, 'http://127.0.0.1:45678/', { lockOrigin: true })
    await act(() => {
      handleEvent?.({ owner, type: 'navigation', url: 'http://127.0.0.1:45678/settings?token=private' })
      handleEvent?.({ owner, type: 'loading', loading: false })
    })
    expect(host.querySelector('input')?.value).toBe('http://localhost:5173/settings?token=private')
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, { x: 480, y: 90, width: 420, height: 400 })
    await act(() => control('标注元素').click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, true)
    await act(() => handleEvent?.({ owner, type: 'selection', selection: {
      url: 'http://127.0.0.1:45678/settings?token=private', selector: '#save', tag: 'button', text: '保存',
      width: 60, height: 32, styles: { display: 'flex' }, screenshot: 'data:image/png;base64,aW1hZ2U=',
    } }))
    const area = host.querySelector('textarea')!
    expect(document.activeElement).toBe(area)
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '按钮再宽一点')
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await render('second', true)
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, null)
    expect(confirm().disabled).toBe(true)
    await act(() => confirm().click())
    expect(add).not.toHaveBeenCalled()
    await render('first')
    await act(() => confirm().click())
    expect(add).toHaveBeenCalledOnce()
    const [annotation] = add.mock.calls[0]!
    expect(annotation).toMatchObject({ draftKey: 'first', comment: '按钮再宽一点', screenshot: { name: 'element.png' } })
    expect(annotation.context).toContain('http://localhost:5173/settings')
    expect(annotation.context).not.toContain('private')
    expect(annotation.context).not.toContain('45678')
    expect(host.querySelector('textarea')).toBeNull()
    await act(() => handleEvent?.({ owner, type: 'window-hidden' }))
    expect(api.close).toHaveBeenCalledWith(owner)
    expect(host.querySelector('input')?.value).toBe('')
    expect(release).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rect.mockRestore()
    vi.unstubAllGlobals()
  }
  expect(release).toHaveBeenCalledOnce()
})
