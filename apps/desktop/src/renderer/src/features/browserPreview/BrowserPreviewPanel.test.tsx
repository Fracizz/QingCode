// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { BrowserPreviewApi, BrowserPreviewEvent } from '../../../../shared/browserPreview'
import { TooltipProvider } from '../../components/primitives'
import { BrowserPreviewPanel } from './BrowserPreviewPanel'

it('预览保留目标地址，批注只能加入选取时的草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let syncPageBounds: (() => void) | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly sync: () => void) {}
    observe(element: Element) { if (element.hasAttribute('aria-busy')) syncPageBounds = this.sync }
    unobserve() {}
    disconnect() { if (syncPageBounds === this.sync) syncPageBounds = undefined }
  })
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(480, 90, 420, 400))
  let handleEvent: ((event: BrowserPreviewEvent) => void) | undefined
  const api = {
    open: vi.fn<BrowserPreviewApi['open']>().mockResolvedValue(true),
    openDocument: vi.fn<BrowserPreviewApi['openDocument']>().mockResolvedValue(true),
    setBounds: vi.fn<BrowserPreviewApi['setBounds']>().mockResolvedValue(undefined),
    setSelecting: vi.fn<BrowserPreviewApi['setSelecting']>().mockResolvedValue(true),
    goBack: vi.fn<BrowserPreviewApi['goBack']>().mockResolvedValue(undefined),
    goForward: vi.fn<BrowserPreviewApi['goForward']>().mockResolvedValue(undefined),
    reload: vi.fn<BrowserPreviewApi['reload']>().mockResolvedValue(undefined),
    zoom: vi.fn<BrowserPreviewApi['zoom']>().mockResolvedValue(undefined),
    setMarkers: vi.fn<BrowserPreviewApi['setMarkers']>().mockResolvedValue(undefined),
    close: vi.fn<BrowserPreviewApi['close']>().mockResolvedValue(undefined),
    onEvent: (listener) => { handleEvent = listener; return () => { handleEvent = undefined } },
  } satisfies BrowserPreviewApi
  vi.stubGlobal('qn', { browserPreview: api, requestPort: vi.fn() })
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
    const back = control('返回上一页')
    const forward = control('前进到下一页')
    expect(forward.disabled).toBe(true)
    // 没有成功提示时不能渲染出数字 0。
    expect(host.querySelector('section')!.lastChild?.textContent).not.toBe('0')
    const input = host.querySelector('input')!
    expect(back.disabled).toBe(true)
    await act(() => {
      handleEvent?.({ owner, type: 'navigation', url: 'http://127.0.0.1:45678/', canGoBack: false, canGoForward: false })
      handleEvent?.({ owner, type: 'loading', loading: false, canGoBack: false, canGoForward: false })
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'http://localhost:5173/settings?token=private')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(back.disabled).toBe(true)
    expect(control('打开网页')).toBeNull()
    expect(input.parentElement?.contains(control('地址历史'))).toBe(true)
    await act(() => input.form!.requestSubmit())
    expect(api.open).toHaveBeenLastCalledWith(owner, 'http://127.0.0.1:45678/settings?token=private', { lockOrigin: true })
    expect(resolve).toHaveBeenCalledOnce()
    expect(release).not.toHaveBeenCalled()
    await act(() => {
      handleEvent?.({ owner, type: 'navigation', url: 'http://127.0.0.1:45678/settings?token=private', canGoBack: true, canGoForward: false })
      handleEvent?.({ owner, type: 'loading', loading: false, canGoBack: true, canGoForward: false })
    })
    const pageBounds = { x: 480, y: 90, width: 420, height: 400 }
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)
    api.setBounds.mockClear()
    await act(() => control('地址历史').click())
    const history = host.querySelector('section[aria-label="地址历史"]')!
    expect(history.textContent).toContain('http://localhost:5173/settings')
    expect(history.textContent).not.toContain('token=private')
    rect.mockReturnValue(new DOMRect(480, 170, 420, 320))
    await act(() => syncPageBounds?.())
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, { ...pageBounds, y: 170, height: 320 })
    await act(() => control('删除地址 http://localhost:5173/settings').click())
    expect(history.textContent).not.toContain('http://localhost:5173/settings')
    expect(api.open).toHaveBeenCalledTimes(2)
    await act(() => control('地址历史').click())
    rect.mockReturnValue(new DOMRect(480, 90, 420, 400))
    await act(() => syncPageBounds?.())
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)
    expect(api.setBounds).not.toHaveBeenCalledWith(owner, null)
    expect(back.disabled).toBe(false)
    await act(() => back.click())
    expect(api.goBack).toHaveBeenCalledExactlyOnceWith(owner)
    expect(api.open).toHaveBeenCalledTimes(2)
    await act(() => {
      handleEvent?.({ owner, type: 'loading', loading: true })
      handleEvent?.({ owner, type: 'navigation', url: 'http://127.0.0.1:45678/', canGoBack: false, canGoForward: true })
    })
    expect(input.value).toBe('http://localhost:5173/')
    expect(back.disabled).toBe(true)
    expect(forward.disabled).toBe(true)
    await act(() => handleEvent?.({ owner, type: 'loading', loading: false, canGoBack: false, canGoForward: true }))
    expect(forward.disabled).toBe(false)
    await act(() => forward.click())
    expect(api.goForward).toHaveBeenCalledExactlyOnceWith(owner)
    expect(api.open).toHaveBeenCalledTimes(2)
    await act(() => {
      handleEvent?.({ owner, type: 'navigation', url: 'http://127.0.0.1:45678/settings?token=private', canGoBack: true, canGoForward: false })
    })
    expect(forward.disabled).toBe(true)
    expect(back.disabled).toBe(false)
    expect(input.value).toBe('http://localhost:5173/settings?token=private')
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.dataset.state = 'open'
    let menuRect = new DOMRect(56, 260, 192, 42)
    menu.getBoundingClientRect = () => menuRect
    api.setBounds.mockClear()
    try {
      await act(async () => { document.body.append(menu) })
      expect(api.setBounds).not.toHaveBeenCalled()

      // Radix 定位和窗口布局可以在浮层打开后改变，菜单移动到网页上时须让出原生视图。
      await act(async () => {
        menuRect = new DOMRect(410, 260, 192, 42)
        await new Promise(requestAnimationFrame)
      })
      expect(api.setBounds).toHaveBeenLastCalledWith(owner, null)
    } finally {
      await act(async () => menu.remove())
    }
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'alertdialog')
    dialog.dataset.state = 'open'
    try {
      await act(async () => { document.body.append(dialog) })
      expect(api.setBounds).toHaveBeenLastCalledWith(owner, null)
    } finally {
      await act(async () => dialog.remove())
    }
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)
    const pick = control('标注元素')
    const viewControls = control('视口与缩放')
    const page = host.querySelector<HTMLDivElement>('section[aria-label="浏览器"] div[aria-busy]')!
    expect(viewControls.getAttribute('aria-expanded')).toBe('false')
    expect(control('放大网页')).toBeNull()
    await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: '-', ctrlKey: true, bubbles: true })))
    expect(api.zoom).toHaveBeenLastCalledWith(owner, 'out')
    await act(() => viewControls.click())
    expect(viewControls.getAttribute('aria-expanded')).toBe('true')
    await act(() => control('手机预览').click())
    const expectViewport = (width: number, height: number) => {
      expect(api.setBounds).toHaveBeenLastCalledWith(owner, { ...pageBounds, viewport: { width, height } })
      expect(page.style.aspectRatio).toBe(`${width} / ${height}`)
    }
    const ratio = (label: string) => [...host.querySelectorAll('button')].find((button) => button.textContent === label)!
    const editPixels = async (field: string, value: string, key = 'Enter') => {
      const input = host.querySelector<HTMLInputElement>(`input[aria-label="手机预览${field}（CSS 像素）"]`)!
      await act(() => {
        input.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    }
    expectViewport(390, 845)
    await act(() => ratio('16:9').click())
    expectViewport(390, 693)
    await editPixels('宽度', '360')
    expectViewport(360, 640)
    await editPixels('高度', '800')
    expect(ratio('自定义').getAttribute('aria-pressed')).toBe('true')
    await editPixels('宽度', '412')
    expectViewport(412, 800)
    await editPixels('宽度', '4097')
    await editPixels('高度', '0')
    await editPixels('高度', '750', 'Escape')
    expectViewport(412, 800)
    await act(() => control('放大网页').click())
    expect(api.zoom).toHaveBeenLastCalledWith(owner, 'in')
    await act(() => handleEvent?.({ owner, type: 'zoom', percent: 125 }))
    expectViewport(412, 800)
    await act(() => control('重置网页缩放（当前 125%）').click())
    expect(api.zoom).toHaveBeenLastCalledWith(owner, 'reset')
    await act(() => viewControls.click())
    expect(control('放大网页')).toBeNull()
    expectViewport(412, 800)
    await act(() => viewControls.click())
    await act(() => control('平板预览（最大 768 CSS 像素）').click())
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)
    expect(page.style.maxWidth).toBe('960px')
    expect(page.style.aspectRatio).toBe('')
    await act(() => control('手机预览').click())
    expectViewport(412, 800)
    await act(() => control('自适应网页宽度').click())
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, pageBounds)
    await act(() => viewControls.click())
    expect(page.style.maxWidth).toBe('')
    expect(pick.querySelector('svg')).toBeTruthy()
    expect(pick.textContent).toBe('')
    await act(() => pick.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('标注元素')
    await act(() => pick.click())
    expect(control('取消选取元素').getAttribute('aria-pressed')).toBe('true')
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'element', expect.stringContaining('Esc'))
    // 选取提示浮在网页里，界面只留读屏状态，网页区域不会被提示条挤压。
    expect(host.querySelector('[role="status"].sr-only')?.textContent).toContain('Esc')
    const selection = {
      url: 'http://127.0.0.1:45678/settings?token=private', selector: '#save', tag: 'button', text: '保存',
      width: 60, height: 32, styles: { display: 'flex' }, screenshot: 'data:image/png;base64,aW1hZ2U=',
    }
    const annotationForm = () => host.querySelector('form[aria-label="网页批注"]')
    const items = () => [...host.querySelectorAll<HTMLLIElement>('li[data-note-id]')]
    const type = (area: HTMLTextAreaElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const textButton = (text: string) => [...host.querySelectorAll('button')].find((button) => button.textContent?.includes(text))!
    await act(() => handleEvent?.({ owner, type: 'selection', selection }))
    expect(annotationForm()?.textContent).toContain('保存')
    expect(annotationForm()?.textContent).toContain('60 × 32')
    expect(annotationForm()?.textContent).not.toContain('#save')
    expect(annotationForm()?.querySelector('img[alt="元素截图"]')).toBeTruthy()
    // 截图开关在标题行，关掉后缩略图随之隐藏。
    const shotToggle = items()[0]!.querySelector<HTMLButtonElement>('button[aria-label="附上截图"]')!
    await act(() => shotToggle.click())
    expect(shotToggle.getAttribute('aria-pressed')).toBe('false')
    expect(annotationForm()?.querySelector('img[alt="元素截图"]')).toBeNull()
    await act(() => shotToggle.click())
    expect(document.activeElement).toBe(items()[0]!.querySelector('textarea'))
    await type(items()[0]!.querySelector('textarea')!, '按钮再宽一点')
    // 网页里按序号标出当前页面上的批注，不带查询参数也能对上页面。
    expect(api.setMarkers).toHaveBeenLastCalledWith(owner, [{ selector: '#save', label: '1' }])

    // 继续标第二处：开始选取时第一处收成摘要，新的一处展开并聚焦；未填写时不能提交。
    await act(() => textButton('再标一处').click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'element', expect.any(String))
    expect(items()[0]!.querySelector('textarea')).toBeNull()
    expect(items()[0]!.textContent).toContain('按钮再宽一点')
    await act(() => handleEvent?.({ owner, type: 'selection', selection: { ...selection, selector: '#title', tag: 'h1', text: '设置' } }))
    expect(items()).toHaveLength(2)
    expect(host.querySelectorAll('textarea')).toHaveLength(1)
    expect(document.activeElement).toBe(items()[1]!.querySelector('textarea'))
    expect(annotationForm()?.textContent).toContain('1 处未填写')
    expect(confirm().disabled).toBe(true)
    expect(api.setMarkers).toHaveBeenLastCalledWith(owner, [{ selector: '#save', label: '1' }, { selector: '#title', label: '2' }])

    // 再次选中同一元素时不重复添加，直接定位到已有的那一处。
    await act(() => control('标注元素').click())
    await act(() => handleEvent?.({ owner, type: 'selection', selection }))
    expect(items()).toHaveLength(2)
    expect(document.activeElement).toBe(items()[0]!.querySelector('textarea'))

    // 点收起的摘要行重新展开，重选第二处：替换元素并保留意见。
    expect(items()[1]!.querySelector('textarea')).toBeNull()
    expect(items()[1]!.textContent).toContain('未填写修改意见')
    await act(() => items()[1]!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
    expect(items()[0]!.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(items()[1]!.querySelector('textarea'))
    await type(items()[1]!.querySelector('textarea')!, '标题改小')
    await act(() => items()[1]!.querySelector<HTMLButtonElement>('button[aria-label="重新选取"]')!.click())
    await act(() => handleEvent?.({ owner, type: 'selection', selection: { ...selection, selector: '#subtitle', tag: 'h2', text: '副标题', width: 80 } }))
    expect(items()).toHaveLength(2)
    expect(items()[1]!.textContent).toContain('80 × 32')
    expect(items()[1]!.querySelector('textarea')!.value).toBe('标题改小')
    // 发送键收起当前处；全部填好后焦点落到提交按钮。
    await act(() => items()[1]!.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(host.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(confirm())

    // 移除后编号重排。
    await act(() => control('标注元素').click())
    await act(() => handleEvent?.({ owner, type: 'selection', selection: { ...selection, selector: '#extra', tag: 'p', text: '多余' } }))
    await act(() => items()[2]!.querySelector<HTMLButtonElement>('button[aria-label="移除这处批注"]')!.click())
    expect(items()).toHaveLength(2)

    await render('second', true)
    expect(api.setBounds).toHaveBeenLastCalledWith(owner, null)
    expect(confirm().disabled).toBe(true)
    await act(() => confirm().click())
    expect(add).not.toHaveBeenCalled()
    await render('first')
    await act(() => confirm().click())
    expect(add).toHaveBeenCalledTimes(2)
    const [annotation] = add.mock.calls[0]!
    expect(annotation).toMatchObject({ draftKey: 'first', comment: '按钮再宽一点', screenshot: { name: 'element.png' } })
    expect(annotation.context).toContain('http://localhost:5173/settings')
    expect(annotation.context).toContain('#save')
    expect(annotation.context).not.toContain('private')
    expect(annotation.context).not.toContain('45678')
    expect(add.mock.calls[1]![0]).toMatchObject({ comment: '标题改小' })
    expect(add.mock.calls[1]![0].context).toContain('#subtitle')
    expect(host.querySelector('textarea')).toBeNull()
    expect(host.textContent).toContain('已将 2 处批注添加到对话草稿')
    expect(api.setMarkers).toHaveBeenLastCalledWith(owner, [])
    expect(document.activeElement).toBe(control('标注元素'))
    const again = [...host.querySelectorAll('button')].find((button) => button.textContent === '继续标注')!
    await act(() => again.click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'element', expect.any(String))
    await act(() => handleEvent?.({ owner, type: 'selection-cancelled' }))
    await act(() => control('框选区域').click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'region', expect.stringContaining('Esc'))
    expect(control('取消框选').getAttribute('aria-pressed')).toBe('true')
    expect(control('标注元素').disabled).toBe(true)
    api.setBounds.mockClear()
    api.setSelecting.mockClear()
    try {
      for (const kind of ['layout', 'view', 'dock', 'terminal', 'side-chat']) {
        await act(async () => { document.documentElement.dataset.qnVt = kind })
        rect.mockReturnValue(new DOMRect(350, 90, 550, 400))
        await act(() => syncPageBounds?.())
      }
    } finally {
      await act(async () => { delete document.documentElement.dataset.qnVt })
    }
    expect(api.setBounds).toHaveBeenCalledExactlyOnceWith(owner, { x: 350, y: 90, width: 550, height: 400 })
    expect(api.setSelecting).not.toHaveBeenCalled()

    const region = { url: selection.url, region: { x: 14, y: 220 }, width: 130, height: 82, screenshot: selection.screenshot }
    await act(() => handleEvent?.({ owner, type: 'selection', selection: region }))
    expect(annotationForm()?.querySelector('img[alt="区域截图"]')).toBeTruthy()
    expect(api.setMarkers).toHaveBeenLastCalledWith(owner, [{ region: { x: 14, y: 220, width: 130, height: 82 }, label: '1' }])
    await type(items()[0]!.querySelector('textarea')!, '调整这块区域')
    await act(() => control('重新选取').click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'region', expect.any(String))
    await act(() => handleEvent?.({ owner, type: 'selection', selection: { ...region, width: 150 } }))
    expect(items()[0]!.querySelector('textarea')!.value).toBe('调整这块区域')
    await act(() => textButton('再标一处').click())
    expect(api.setSelecting).toHaveBeenLastCalledWith(owner, 'region', expect.any(String))
    await act(() => handleEvent?.({ owner, type: 'selection', selection: { ...region, region: { x: 200, y: 220 } } }))
    expect(items()).toHaveLength(2)
    await type(items()[1]!.querySelector('textarea')!, '这块只发文字')
    await act(() => control('附上截图').click())
    await act(() => confirm().click())
    const [picked] = add.mock.calls[2]!
    expect(picked).toMatchObject({ draftKey: 'first', comment: '调整这块区域', screenshot: { name: 'region.png' } })
    expect(picked.context).toContain('http://localhost:5173/settings')
    expect(picked.context).toContain('x=14，y=220')
    expect(picked.context).toContain('150 × 82')
    expect(picked.context).not.toMatch(/private|45678|元素|undefined/)
    expect(add.mock.calls[3]![0].screenshot).toBeUndefined()
    expect(document.activeElement).toBe(control('框选区域'))
    await act(() => handleEvent?.({ owner, type: 'window-hidden' }))
    expect(api.close).toHaveBeenCalledWith(owner)
    expect(input.value).toBe('')
    expect(back.disabled).toBe(true)
    expect(release).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rect.mockRestore()
    vi.unstubAllGlobals()
  }
  expect(release).toHaveBeenCalledOnce()
})

it('文件文档在网页预览中运行，地址栏只读且不提供批注', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  let handleEvent: ((event: BrowserPreviewEvent) => void) | undefined
  const api = {
    open: vi.fn<BrowserPreviewApi['open']>().mockResolvedValue(true),
    openDocument: vi.fn<BrowserPreviewApi['openDocument']>().mockResolvedValue(true),
    setBounds: vi.fn<BrowserPreviewApi['setBounds']>().mockResolvedValue(undefined),
    setSelecting: vi.fn<BrowserPreviewApi['setSelecting']>().mockResolvedValue(true),
    goBack: vi.fn<BrowserPreviewApi['goBack']>().mockResolvedValue(undefined),
    goForward: vi.fn<BrowserPreviewApi['goForward']>().mockResolvedValue(undefined),
    reload: vi.fn<BrowserPreviewApi['reload']>().mockResolvedValue(undefined),
    zoom: vi.fn<BrowserPreviewApi['zoom']>().mockResolvedValue(undefined),
    setMarkers: vi.fn<BrowserPreviewApi['setMarkers']>().mockResolvedValue(undefined),
    close: vi.fn<BrowserPreviewApi['close']>().mockResolvedValue(undefined),
    onEvent: (listener) => { handleEvent = listener; return () => { handleEvent = undefined } },
  } satisfies BrowserPreviewApi
  vi.stubGlobal('qn', { browserPreview: api, requestPort: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const html = '<script>document.body.textContent = 1</script>'
  const control = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  try {
    await act(() => root.render(<TooltipProvider>
      <BrowserPreviewPanel scopeKey="project" draftKey="draft" document={{ name: 'demo.html', html }} onAddAnnotation={vi.fn()} />
    </TooltipProvider>))
    const [owner] = api.openDocument.mock.calls[0]!
    expect(api.openDocument).toHaveBeenCalledExactlyOnceWith(owner, html)
    expect(api.open).not.toHaveBeenCalled()
    const input = host.querySelector('input')!
    expect(input.value).toBe('demo.html')
    expect(input.readOnly).toBe(true)
    await act(() => handleEvent?.({ owner, type: 'loading', loading: false, canGoBack: false, canGoForward: false }))
    expect(control('标注元素').disabled).toBe(true)
    expect(control('前进到下一页').disabled).toBe(true)
    await act(() => input.form!.requestSubmit())
    expect(api.open).not.toHaveBeenCalled()
    await act(() => control('刷新').click())
    expect(api.reload).toHaveBeenCalledExactlyOnceWith(owner)
    await act(() => handleEvent?.({ owner, type: 'error', code: 'navigation-blocked' }))
    expect(host.textContent).toContain('文件预览不能跳转到其他页面。')
    expect(control('视口与缩放')).toBeTruthy()
    await act(() => control('刷新').click())
    expect(api.reload).toHaveBeenCalledTimes(2)
    expect(api.openDocument).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('跳到目标机其他端口时另建转发，外部站点和反复跳转时提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  let handleEvent: ((event: BrowserPreviewEvent) => void) | undefined
  const open = vi.fn<BrowserPreviewApi['open']>().mockResolvedValue(true)
  const none = vi.fn(async () => {})
  const api = {
    open, openDocument: vi.fn(async () => true), setBounds: none, setSelecting: vi.fn(async () => true), goBack: none, goForward: none,
    reload: none, zoom: none, setMarkers: none, close: none,
    onEvent: (listener) => { handleEvent = listener; return () => { handleEvent = undefined } },
  } satisfies BrowserPreviewApi
  vi.stubGlobal('qn', { browserPreview: api, requestPort: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const release = vi.fn()
  const resolve = vi.fn(async (url: string) => ({ url: url.replace('localhost:', '127.0.0.1:2'), restrictOrigin: true, release }))
  const leave = (url: string) => act(async () => handleEvent?.({
    owner: open.mock.lastCall![0], type: 'error', code: 'outside-forwarded-origin', url,
  }))
  try {
    await act(() => root.render(<TooltipProvider>
      <BrowserPreviewPanel scopeKey="project" draftKey="draft" initialUrl="http://localhost:5173/" resolveUrl={resolve} onAddAnnotation={() => true} />
    </TooltipProvider>))
    await leave('http://0.0.0.0:8080/login?next=1')
    expect(resolve).toHaveBeenLastCalledWith('http://localhost:8080/login?next=1')
    expect(open).toHaveBeenLastCalledWith(expect.any(String), 'http://127.0.0.1:28080/login?next=1', { lockOrigin: true })
    expect(release).toHaveBeenCalledOnce()
    expect(host.querySelector('input')!.value).toBe('http://localhost:8080/login?next=1')
    expect(host.textContent).not.toContain('不在当前转发的站点内')

    await leave('https://sso.example.com/auth?token=private')
    expect(open).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('网页要跳转到 https://sso.example.com，')
    expect(host.textContent).not.toContain('private')

    for (const port of [5173, 8080, 5173, 8080]) await leave(`http://localhost:${port}/`)
    expect(open).toHaveBeenCalledTimes(4)
    expect(host.textContent).toContain('网页要跳转到 http://localhost:8080，')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
