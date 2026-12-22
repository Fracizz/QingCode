// @vitest-environment jsdom
import type { UserInput } from '@qn/codex-client'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createGateway, GatewayClient, setGateway } from '../client'
import type { DraftImage } from '../composerLogic'
import { useMobilePreferences } from '../mobilePreferences'
import * as projectApi from '../projectApi'
import type { SendMode } from '../store'
import { Composer } from './Composer'

const picture = vi.hoisted(() => ({ browser: false, prepare: vi.fn() }))
vi.mock('../browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserGateway')>(), get browserBuild() { return picture.browser },
}))
vi.mock('../browserImages', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserImages')>(), prepareBrowserImages: picture.prepare,
}))

const skill = { name: 'pdf', description: '处理 PDF', scope: 'user', path: '/skills/pdf/SKILL.md' }

it('手机用上下键和底部列表回填纯文本，触屏点选保留当前草稿和图片', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const dialog = HTMLDialogElement.prototype
  const oldShow = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const oldClose = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn().mockResolvedValue(true)
  const image = { name: 'old.png', mime: 'image/png', dataUrl: 'data:image/png;base64,YQ==' }
  const draftImage = { name: 'current.png', mime: 'image/png', dataUrl: 'data:image/png;base64,Yg==' }
  function Harness() {
    const [text, setText] = useState('检查 [old.png]\n第二行\n第三行保留')
    const [images, setImages] = useState<readonly DraftImage[]>([image])
    const [historyOpen, setHistoryOpen] = useState(false)
    return <>
      <button type="button" data-test-draft onClick={() => {
        setText('正在写 [current.png]')
        setImages([draftImage])
      }}>草稿</button>
      <button type="button" data-test-history onClick={() => setHistoryOpen(true)}>打开输入历史</button>
      <Composer draftKey="mobile-input-history" historyScope="mobile-input-history" text={text} images={images}
        historyDialog={historyOpen ? { onClose: () => setHistoryOpen(false) } : undefined}
        onChangeText={(next, nextImages) => { setText(next); if (nextImages) setImages(nextImages) }}
        onSend={async (message, attachments, mode) => {
          await onSend(message, attachments, mode)
          setText('')
          setImages([])
          return true
        }} onInterrupt={() => {}} running={false} sending={false} annotations={[]}
        onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}} quoteDraft={null}
        onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false} />
    </>
  }
  try {
    await act(() => root.render(<Harness />))
    const textarea = host.querySelector('textarea')!
    const content = host.querySelector('.cm-content')!
    const press = (key: string) => act(() => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    await press('ArrowUp')
    expect(textarea.value).toBe('检查\n第二行\n第三行保留')
    expect(host.querySelector('button[aria-label="移除 old.png"]')).toBeNull()
    await press('ArrowDown')
    expect(textarea.value).toBe('')

    await act(() => host.querySelector<HTMLButtonElement>('[data-test-draft]')!.click())
    await press('ArrowUp')
    expect(textarea.value).toBe('正在写 [current.png]')
    await act(() => host.querySelector<HTMLButtonElement>('[data-test-history]')!.click())
    const option = host.querySelector<HTMLButtonElement>('dialog li button')!
    expect(option.textContent).toBe('检查\n第二行\n第三行保留')
    await act(() => option.click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(textarea.value).toBe('正在写 [current.png]\n\n检查\n第二行\n第三行保留')
    expect(host.querySelector('button[aria-label="移除 current.png"]')).not.toBeNull()
    expect(onSend).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const [name, descriptor] of [['showModal', oldShow], ['close', oldClose]] as const) {
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else Reflect.deleteProperty(dialog, name)
    }
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('原生输入框只在草稿或宽度变化时重新测高', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  type ResizeEntry = Pick<ResizeObserverEntry, 'borderBoxSize'>
  let onResize: (entries: ResizeEntry[]) => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof onResize) { onResize = callback }
    observe() {}
    disconnect() {}
  })
  let onFrame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { onFrame = callback; return 1 })
  const size = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 56))
  const measure = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (text: string, running = false) => act(() => root.render(
    <Composer draftKey="textarea-sizing" text={text} onChangeText={() => {}} onSend={async () => false} onInterrupt={() => {}}
      running={running} sending={false} annotations={[]} onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}}
      quoteDraft={null} onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false} />,
  ))
  const resize = (inlineSize: number, blockSize: number) => act(() => onResize([{ borderBoxSize: [{ inlineSize, blockSize }] }]))
  try {
    await render('草稿')
    const input = host.querySelector('textarea')!
    expect(input.style.height).toBe('60px')
    expect(measure).toHaveBeenCalledOnce()
    await render('草稿', true)
    await resize(320, 70)
    expect(measure).toHaveBeenCalledOnce()

    measure.mockReturnValue(80)
    await render('草稿\n换行', true)
    expect(measure).toHaveBeenCalledTimes(2)
    expect(input.style.height).toBe('80px')
    measure.mockReturnValue(100)
    await resize(260, 80)
    expect(measure).toHaveBeenCalledTimes(2)
    await act(() => onFrame?.(0))
    expect(measure).toHaveBeenCalledTimes(3)
    expect(input.style.height).toBe('100px')
  } finally {
    await act(() => root.unmount())
    host.remove()
    size.mockRestore()
    measure.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('只有空草稿显示建议，点按后填入可编辑的消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn().mockResolvedValue(true)
  function Harness() {
    const [text, onChangeText] = useState('我的草稿')
    return <Composer draftKey="prompt-suggestion-test" agent="claude" text={text} onChangeText={onChangeText}
      promptSuggestion="继续跑测试" onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false}
      annotations={[]} onUpdateAnnotation={vi.fn()} onRemoveAnnotation={vi.fn()}
      quoteDraft={null} onConfirmQuote={vi.fn()} onCancelQuote={vi.fn()} canSteer={false} />
  }
  const option = () => host.querySelector<HTMLButtonElement>('[aria-label="填入建议：继续跑测试"]')
  try {
    await act(() => root.render(<Harness />))
    const textarea = host.querySelector('textarea')!
    expect(textarea.value).toBe('我的草稿')
    expect(option()).toBeNull()
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => option()!.click())
    expect(textarea.value).toBe('继续跑测试')
    expect(document.activeElement).toBe(textarea)
    expect(option()).toBeNull()
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('上一轮被停止且草稿为空时，发送键改为继续', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn().mockResolvedValue(true)
  const onContinue = vi.fn()
  function Harness() {
    const [text, onChangeText] = useState('')
    return <Composer draftKey="continue-test" agent="claude" text={text} onChangeText={onChangeText}
      onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false}
      continueAction={{ disabled: false, onClick: onContinue }}
      annotations={[]} onUpdateAnnotation={vi.fn()} onRemoveAnnotation={vi.fn()}
      quoteDraft={null} onConfirmQuote={vi.fn()} onCancelQuote={vi.fn()} canSteer={false} />
  }
  const sendButton = () => host.querySelector<HTMLButtonElement>('.qn-send-button')!
  try {
    await act(() => root.render(<Harness />))
    expect(sendButton().getAttribute('aria-label')).toBe('继续')
    await act(() => sendButton().click())
    expect(onContinue).toHaveBeenCalledOnce()
    const textarea = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '换个方向')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(sendButton().getAttribute('aria-label')).toBe('发送')
    await act(() => sendButton().click())
    expect(onSend).toHaveBeenCalledOnce()
    expect(onContinue).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('输入 / 列出技能，发送时保留标记位置并附带 skill 输入', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onSend = vi.fn<(text: string, attachments: UserInput[]) => Promise<boolean>>().mockResolvedValue(true)
  const onOpenSkill = vi.fn()
  function Harness() {
    const [text, setText] = useState('')
    return <Composer draftKey="skills-test" text={text} onChangeText={setText} onSend={onSend} onInterrupt={() => {}}
      running={false} sending={false} annotations={[]} onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}}
      quoteDraft={null} onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false}
      commands={{ run: () => {}, unavailable: () => null }} skills={[skill]} onOpenSkill={onOpenSkill} />
  }
  const textarea = () => host.querySelector('textarea')!
  const type = async (value: string, caret = value.length) => {
    const input = textarea()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
    input.setSelectionRange(caret, caret)
    await act(() => { input.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  const button = (name: string) => [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === name || item.textContent?.includes(name))

  try {
    await act(() => root.render(<Harness />))
    await type('/')
    const slashRows = [...host.querySelectorAll('.qn-slash-row')]
    const command = slashRows.find((row) => row.textContent?.includes('/refresh'))
    expect(command?.querySelector('.qn-mono.font-normal')?.textContent).toBe('/refresh')
    expect(command?.lastElementChild?.textContent).toBe('Agent内置')
    const labeledRows = slashRows.filter((row) => row.lastElementChild?.textContent === '用户')
    expect(labeledRows).toHaveLength(1)
    expect(labeledRows[0]?.querySelector('.qn-mono.font-normal')?.textContent).toBe('/pdf')

    await type('/pd')
    const option = button('处理 PDF')
    expect(option).toBeDefined()
    await act(() => option!.click())
    expect(textarea().value).toBe('/pdf ')
    expect(host.querySelector('[data-inline-code]')?.getAttribute('data-inline-code')).toBe('/pdf')

    await act(() => host.querySelector<HTMLElement>('[role="button"][data-inline-code="/pdf"]')!.click())
    expect(onOpenSkill).toHaveBeenCalledWith('/skills/pdf/SKILL.md')

    await type('请用 /pdf 总结一下')
    await act(() => button('发送')!.click())
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0]![0]).toBe('请用 /pdf 总结一下')
    expect(onSend.mock.calls[0]![1]).toEqual([{ type: 'skill', name: 'pdf', path: '/skills/pdf/SKILL.md' }])

    // 手动删掉标记后不再随消息发送技能。
    await type('再总结 /pd')
    await act(() => button('处理 PDF')!.click())
    expect(textarea().value).toBe('再总结 /pdf ')
    await type('再总结 ')
    await act(() => button('发送')!.click())
    expect(onSend.mock.calls[1]![0]).toBe('再总结 ')
    expect(onSend.mock.calls[1]![1]).toEqual([])

    // 手动敲出完整技能名：输入框里上色，发送时同样按 skill 输入。
    await type('/pdf all')
    expect(host.querySelector('[data-inline-code]')?.textContent).toBe('/pdf')
    expect(host.querySelector('.qn-composer-mirror')?.textContent).toBe('/pdf all')
    const skill = host.querySelector('[data-inline-code]')
    const editor = textarea().closest<HTMLElement>('.qn-composer-editor')!
    await act(() => textarea().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    expect(editor.dataset.composing).toBe('true')
    await type('/pdf all zong')
    expect(host.querySelector('[data-inline-code]')).toBe(skill)
    await type('/pdf all 总结')
    await act(() => textarea().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    expect(editor.dataset.composing).toBeUndefined()
    expect(host.querySelector('[data-inline-code]')).toBe(skill)
    await type('/pdf all')
    await act(() => button('发送')!.click())
    expect(onSend.mock.calls[2]![0]).toBe('/pdf all')
    expect(onSend.mock.calls[2]![1]).toEqual([{ type: 'skill', name: 'pdf', path: '/skills/pdf/SKILL.md' }])

    await type('/pdfx')
    expect(host.querySelector('.qn-composer-mirror')).toBeNull()

    // 光标停在正文中间也能用 / 调出技能，选中后只替换光标前的片段。
    await type('先读 /p 再总结', '先读 /p'.length)
    await act(() => button('处理 PDF')!.click())
    expect(textarea().value).toBe('先读 /pdf 再总结')
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    expect(textarea().selectionStart).toBe('先读 /pdf '.length)
    // 光标后紧贴文字时不弹出，避免把后文当成技能名。
    await type('先读 /p再总结', '先读 /p'.length)
    expect(button('处理 PDF')).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('运行中点按发送键按设置发送，不能引导时显示排队', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onSend = vi.fn<(text: string, attachments: UserInput[], mode: SendMode) => Promise<boolean>>().mockResolvedValue(false)
  const onInterrupt = vi.fn()
  const render = (text: string, canSteer = true, pendingAgent?: 'codex' | 'claude' | 'pi') => act(() => root.render(
    <Composer draftKey="running-test" text={text} onChangeText={() => {}} onSend={onSend} onInterrupt={onInterrupt}
      running sending={!!pendingAgent} agent={pendingAgent} annotations={[]} onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}}
      quoteDraft={null} onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={canSteer} />,
  ))
  const send = () => host.querySelector<HTMLButtonElement>('.qn-send-button')!
  try {
    // 手机默认排队，引导需用户长按选择或在设置里改。
    await render('补充')
    expect(send().getAttribute('aria-label')).toBe('排队')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="停止运行"]')!.click())
    expect(onInterrupt).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
    expect(host.querySelector('textarea')!.value).toBe('补充')
    for (const agent of ['codex', 'claude', 'pi'] as const) {
      await render('补充', true, agent)
      await act(() => host.querySelector<HTMLButtonElement>('[aria-label="停止运行"]')!.click())
      expect(host.querySelector('textarea')!.value).toBe('补充')
    }
    expect(onInterrupt).toHaveBeenCalledTimes(4)
    await act(() => useMobilePreferences.setState({ runningSend: 'steer' }))
    await render('补充')
    expect(send().getAttribute('aria-label')).toBe('引导')
    await act(() => send().click())
    await render('补充', false)
    expect(send().getAttribute('aria-label')).toBe('排队')
    await render('/project-check 补充')
    expect(send().getAttribute('aria-label')).toBe('引导')
    await render('/goal')
    expect(send().getAttribute('aria-label')).toBe('排队')
    await act(() => useMobilePreferences.setState({ runningSend: 'interrupt' }))
    await render('补充')
    expect(send().getAttribute('aria-label')).toBe('插入')
    await act(() => send().click())
    expect(onSend.mock.calls.map((call) => call[2])).toEqual(['steer', 'immediate'])
  } finally {
    await act(() => root.unmount())
    useMobilePreferences.setState(initial)
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('外接键盘用方向键选择项目文件，Enter 或 Tab 只插入路径', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn().mockResolvedValue(true)
  const project = { id: 'p', targetId: 'local', name: '项目', path: '/p', lastOpenedAt: 0 }
  const suggest = vi.spyOn(projectApi, 'suggestFiles').mockResolvedValue(['a.md', 'b.md'].map((path) =>
    ({ path, name: path, kind: 'file', size: 0, mtimeMs: 0 })))
  function Harness() {
    const [text, setText] = useState('')
    return <Composer draftKey="keyboard-files" text={text} onChangeText={setText} onSend={onSend}
      onInterrupt={() => {}} running={false} sending={false} project={project} annotations={[]}
      onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}} quoteDraft={null}
      onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false} />
  }
  try {
    await act(() => root.render(<Harness />))
    const input = host.querySelector('textarea')!
    for (const key of ['Enter', 'Tab']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '@')
        input.setSelectionRange(1, 1)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(() => vi.advanceTimersByTimeAsync(200))
      expect(suggest).toHaveBeenCalledWith(project, '', expect.any(AbortSignal), undefined)
      await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
      expect(host.querySelector('[aria-current="true"]')?.textContent).toBe('b.md')
      await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
      expect(input.value).toBe('`b.md` ')
      expect(onSend).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(30))
    }
  } finally {
    await act(() => root.unmount())
    suggest.mockRestore()
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([true, false])('只有浏览器版接收粘贴的图片，带文字的剪贴板按文字处理（浏览器版：%s）', async (browser) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  picture.browser = browser
  picture.prepare.mockReset().mockResolvedValue({ images: [{ name: 'shot.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }], skipped: 0 })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const change = vi.fn()
  const file = new File(['x'], 'shot.png', { type: 'image/png' })
  const paste = (text: string) => act(async () => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [file], types: ['Files'], getData: () => text } })
    host.querySelector('.qn-composer')!.dispatchEvent(event)
  })
  try {
    await act(() => root.render(<Composer draftKey="paste-image" text="" images={[]} onChangeText={change} onSend={async () => false}
      onInterrupt={() => {}} running={false} sending={false} annotations={[]} onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}}
      quoteDraft={null} onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false} />))
    await paste('单元格')
    expect(picture.prepare).not.toHaveBeenCalled()
    await paste('')
    if (browser) {
      expect(picture.prepare).toHaveBeenCalledWith([file], expect.anything())
      expect(change).toHaveBeenCalledWith(expect.stringContaining('[shot.png]'), [expect.objectContaining({ name: 'shot.png' })])
    } else expect(picture.prepare).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    picture.browser = false
    vi.unstubAllGlobals()
  }
})

it('选图在光标处插入可预览的省略标签，移除与发送都对应原图', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const gateway = createGateway() as GatewayClient
  setGateway(gateway)
  const name = '12345678-很长的截图文件名称-abcdefg.png'
  const first = { name, mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }
  const second = { name: '短图.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AQ==' }
  const device = vi.spyOn(gateway, 'device').mockResolvedValue({ images: [first, second], skipped: 0 })
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn<(text: string, attachments: UserInput[], mode: SendMode) => Promise<boolean>>().mockResolvedValue(false)
  function Harness() {
    const [text, setText] = useState('看这里')
    const [images, setImages] = useState<readonly DraftImage[]>([])
    return <Composer draftKey="images-test" text={text} images={images} onChangeText={(next, photos) => {
      setText(next)
      if (photos) setImages(photos)
    }} onSend={onSend} onInterrupt={() => {}} running={false} sending={false} annotations={[]}
      onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}} quoteDraft={null} onConfirmQuote={() => {}}
      onCancelQuote={() => {}} canSteer={false} />
  }

  try {
    await act(() => root.render(<Harness />))
    const area = host.querySelector('textarea')!
    await act(async () => {
      area.setSelectionRange(1, 1)
      host.querySelector<HTMLButtonElement>('[aria-label="添加图片"]')!.click()
    })
    const label = host.querySelector<HTMLElement>('.qn-composer-image-reference')!
    expect(label.querySelector('svg.lucide-image.qn-reference-icon')).not.toBeNull()
    expect(label.querySelector<HTMLElement>('[data-label]')?.dataset.label).toBe('12345678…abcdefg.png')
    expect(label.textContent).toBe('[12345678…abcdefg.png]')
    expect(label.dataset.inlineCode).toBe(label.textContent)
    expect(area.value).toBe('看 [12345678…abcdefg.png] [短图.png] 这里')
    expect(area.selectionStart).toBe(area.value.indexOf('这里'))
    const start = area.value.indexOf(label.textContent!)
    const end = start + label.textContent!.length
    area.setSelectionRange(end, end)
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })))
    expect([area.selectionStart, area.selectionEnd]).toEqual([start, start])
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight', shiftKey: true })))
    expect([area.selectionStart, area.selectionEnd]).toEqual([start, end])
    area.setSelectionRange(start + 1, start + 1)
    await act(() => area.dispatchEvent(new Event('selectionchange')))
    expect([area.selectionStart, area.selectionEnd]).toEqual([start, start])
    await act(() => label.click())
    const dialog = host.querySelector('dialog[open]')!
    expect(dialog.getAttribute('aria-label')).toBe(name)
    expect(dialog.querySelector('img')?.src).toBe(first.dataUrl)
    const navigate = (direction: string) => dialog.querySelector<HTMLButtonElement>(`[aria-label="${direction}张图片"]`)!
    const position = () => dialog.querySelector('[aria-label="图片位置"]')?.textContent
    const swipeLeft = () => {
      const stage = dialog.querySelector('.qn-image-stage')!
      const touch = (clientX: number) => ({ identifier: 1, clientX, clientY: 40 })
      stage.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [touch(150)] }))
      stage.dispatchEvent(Object.assign(new Event('touchend', { bubbles: true, cancelable: true }), {
        touches: [], changedTouches: [touch(50)],
      }))
    }
    expect(position()).toBe('1 / 2')
    expect(navigate('上一').disabled).toBe(true)
    await act(() => dialog.querySelector('img')!.dispatchEvent(new Event('load')))
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click())
    await act(swipeLeft)
    expect(position()).toBe('1 / 2')
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="适应窗口"]')!.click())
    await act(swipeLeft)
    expect(position()).toBe('2 / 2')
    expect(dialog.querySelector('img')?.src).toBe(second.dataUrl)
    expect(navigate('下一').disabled).toBe(true)
    await act(() => navigate('上一').click())
    expect(dialog.querySelector('img')?.src).toBe(first.dataUrl)
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除 短图.png"]')!.click())
    expect(area.value).toBe('看 [12345678…abcdefg.png] 这里')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-image-thumbnail')!.click())
    expect(host.querySelector('dialog[open] [aria-label="切换图片"]')).toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('dialog[open] [aria-label="关闭"]')!.click())
    await act(() => host.querySelector<HTMLButtonElement>('.qn-send-button')!.click())
    expect(onSend).toHaveBeenCalledWith(`看 [${name}] 这里`,
      [{ type: 'image', url: first.dataUrl }], 'queue')
    expect(host.querySelectorAll('.qn-composer-image-reference')).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    device.mockRestore()
    for (const name of ['showModal', 'close'] as const) {
      if (dialogMethods[name]) Object.defineProperty(dialogPrototype, name, dialogMethods[name])
      else Reflect.deleteProperty(dialogPrototype, name)
    }
    setGateway(null)
    vi.unstubAllGlobals()
  }
})
