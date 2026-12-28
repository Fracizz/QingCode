// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { deleteCharBackward, undo } from '@codemirror/commands'
import { act, createRef, useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { rememberAccessMode } from '../features/access/accessModel'
import * as fsSearch from '../features/explorer/useFsSearch'
import { useRunningSend } from '../features/settings/runningSend'
import { useSettings } from '../features/settings/settingsStore'
import type { Attachment } from '../lib/attachments'
import { useCodex } from '../store/codex'
import { Composer } from './Composer'
import { TooltipProvider } from './primitives'

it('桌面主聊和侧聊可以跨 Agent 回填同一项目成功提交的输入', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const initial = useCodex.getState()
  const cwd = '/composer-history-test'
  useCodex.setState({ currentTargetId: 'local', currentCwd: cwd })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const boundary = createRef<HTMLDivElement>()
  const onSend = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  function Harness({ sideAgent }: { sideAgent?: 'claude' | 'pi' }) {
    const [value, onChange] = useState(sideAgent ? '' : '第一行\n第二行')
    return <Composer agent={sideAgent ?? 'codex'} suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      compact={!!sideAgent} sideScope={sideAgent ? { key: 'side', targetId: 'local', cwd, threadId: null } : undefined}
      onSend={async (text, mode) => {
        const accepted = await onSend(text, mode)
        if (accepted) onChange('')
        return accepted
      }} onInterrupt={() => {}} running={false} sending={false} error={null} onClearError={() => {}} />
  }
  const render = (sideAgent?: 'claude' | 'pi') => act(() => root.render(
    <TooltipProvider><Harness key={sideAgent ?? 'main'} sideAgent={sideAgent} /></TooltipProvider>,
  ))
  const textarea = () => host.querySelector('textarea')!
  const content = () => host.querySelector<HTMLElement>('.cm-content')!
  const press = (key: string, options: KeyboardEventInit = {}) => act(() => {
    content().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
  })
  const send = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
  try {
    await render()
    await press('ArrowUp')
    expect(textarea().value).toBe('第一行\n第二行')
    await send()
    await act(() => {
      const view = EditorView.findFromDOM(content())!
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '较早 @note' } })
    })
    await send()
    await act(() => {
      const view = EditorView.findFromDOM(content())!
      view.dispatch({ changes: { from: 0, insert: '最近输入' } })
    })
    await send()
    await render('claude')
    await press('ArrowUp', { isComposing: true })
    await press('ArrowUp', { shiftKey: true })
    expect(textarea().value).toBe('')
    await press('ArrowUp')
    expect(textarea().value).toBe('最近输入')
    await press('ArrowUp')
    expect(textarea().value).toBe('较早 @note')
    expect(host.querySelector('[role="option"]')).toBeNull()
    await press('ArrowUp')
    expect(textarea().value).toBe('较早 @note')
    await press('ArrowDown')
    expect(textarea().value).toBe('最近输入')
    await press('ArrowDown')
    expect(textarea().value).toBe('')
    await render('pi')
    await press('ArrowUp')
    expect(textarea().value).toBe('最近输入')
    expect(onSend).toHaveBeenCalledTimes(3)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('输入框只给已识别的技能添加行内样式，编辑和发送继续使用原文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // jsdom 不做排版；补上测量接口以挂载实际编辑器并验证其文档选区。
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const boundary = createRef<HTMLDivElement>()
  const onSend = vi.fn()
  const skill = { name: 'review', path: '/skills/review/SKILL.md' }
  const draft = '请用 /review 检查 /tmp/file'
  function Harness() {
    const [value, onChange] = useState(draft)
    return <Composer agent="codex" suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      slash={{ items: [], skills: [], knownSkills: [skill], onSkillsChange: vi.fn(), onCommand: vi.fn() }}
      onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false} error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const mark = host.querySelector('[data-inline-code]')
    expect(mark?.getAttribute('data-inline-code')).toBe('/review')
    expect(mark?.parentElement?.textContent).toBe(draft)
    expect(area.value).toBe(draft)
    const content = host.querySelector<HTMLElement>('.cm-content')!
    const view = EditorView.findFromDOM(content)!
    expect(content.querySelector<HTMLElement>('[data-composer-reference]')?.contentEditable).toBe('false')
    await act(() => area.setSelectionRange(4, 4))
    expect(view.state.selection.main.head).toBe(3)
    await act(() => area.setSelectionRange(10, 10))
    await act(() => { deleteCharBackward(view) })
    expect(area.value).toBe('请用  检查 /tmp/file')
    await act(() => { undo(view) })
    expect(area.value).toBe(draft)
    await act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onSend.mock.calls[0]?.[0]).toBe(draft)
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', compact: false, sendKey: 'enter' },
  { agent: 'claude', compact: true, sendKey: 'ctrlEnter' },
  { agent: 'pi', compact: true, sendKey: 'ctrlEnterNewline' },
  { agent: 'codex', compact: false, sendKey: 'ctrlEnterNewline' },
] as const)('$agent（$sendKey）的文件候选展开时仍可换行，发送时保留多行草稿', async ({ agent, compact, sendKey }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const initial = useCodex.getState()
  const { settings } = useSettings.getState()
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/project' })
  useSettings.setState({ settings: { ...settings, general: { ...settings.general, sendKey } } })
  const search = vi.spyOn(fsSearch, 'useFsSearch').mockReturnValue({
    matches: [{ path: '/project/note.txt' }], done: true, truncated: false, error: null, searching: false,
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const boundary = createRef<HTMLDivElement>()
  const onSend = vi.fn()
  const first = '检查 @note'
  function Harness() {
    const [value, onChange] = useState(first)
    return <Composer agent={agent} compact={compact} suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      onSend={onSend} onInterrupt={vi.fn()} running sending={false} error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const content = host.querySelector<HTMLElement>('.cm-content')!
    const view = EditorView.findFromDOM(content)!
    const enter = (options: KeyboardEventInit = {}) => act(() => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
    })
    await act(() => area.setSelectionRange(first.length, first.length))
    expect(host.querySelector('[role="option"]')?.textContent).toContain('note.txt')

    if (sendKey === 'ctrlEnterNewline') {
      await enter({ ctrlKey: true, isComposing: true })
      expect(area.value).toBe(first)
      await enter({ ctrlKey: true })
      expect(area.value).toBe(`${first}\n`)
      await act(() => { undo(view) })
      expect(area.value).toBe(first)
      await enter({ metaKey: true })
    } else {
      await enter({ shiftKey: true })
    }
    expect(area.value).toBe(`${first}\n`)
    expect(host.querySelector('[role="option"]')).toBeNull()
    if (sendKey === 'ctrlEnter') {
      await enter()
      expect(area.value).toBe(`${first}\n\n`)
    }
    const draft = `${area.value}然后继续`
    await act(() => view.dispatch(view.state.replaceSelection('然后继续')))
    expect(onSend).not.toHaveBeenCalled()
    await enter({ ctrlKey: sendKey === 'ctrlEnter' })
    expect(onSend).toHaveBeenCalledExactlyOnceWith(draft, 'queue')
    if (sendKey === 'ctrlEnterNewline') {
      await enter({ ctrlKey: true, shiftKey: true })
      expect(onSend).toHaveBeenLastCalledWith(draft, 'steer')
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    search.mockRestore()
    useCodex.setState(initial, true)
    useSettings.setState({ settings })
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('编辑排队消息时 Enter 保存，并兼容 Ctrl+Enter 换行设置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const { settings } = useSettings.getState()
  useSettings.setState({ settings: { ...settings, general: { ...settings.general, sendKey: 'ctrlEnterNewline' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const boundary = createRef<HTMLDivElement>()
  const save = vi.fn()
  const onSend = vi.fn()
  function Harness() {
    const [value, onChange] = useState('第一行待替换第二行')
    return <Composer agent="codex" suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      queuedEdit={{ id: 1, canSave: true, save, cancel: vi.fn(), remove: vi.fn() }} onSend={onSend}
      onInterrupt={vi.fn()} running sending={false} error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const content = host.querySelector<HTMLElement>('.cm-content')!
    const enter = (options: KeyboardEventInit = {}) => act(() => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
    })
    area.setSelectionRange(3, 6)
    await enter({ ctrlKey: true })
    expect(area.value).toBe('第一行\n第二行')
    expect(area.selectionStart).toBe(4)
    await enter({ shiftKey: true })
    expect(area.value).toBe('第一行\n\n第二行')
    expect(save).not.toHaveBeenCalled()
    await enter()
    expect(save).toHaveBeenCalledOnce()
    await enter({ ctrlKey: true, shiftKey: true })
    expect(save).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState({ settings })
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it.each(['selection', 'annotation', 'attachment'] as const)('快捷标签聚焦时预览正文，填入时保留已有草稿（%s）', async (draftType) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn()
  const boundary = createRef<HTMLDivElement>()
  const text = '检查\n  继续'
  const entries = [{ id: 'review', name: '检查', text, send: true }]
  const attachments: Attachment[] = draftType === 'attachment'
    ? [{ id: 'a', name: 'a.txt', kind: 'file', size: 1, localPath: '/a.txt', targetPath: '/a.txt', status: 'ready' }]
    : []
  function Harness() {
    const [value, onChange] = useState(draftType === 'selection' ? 'abcDEF' : '')
    return <Composer agent="codex" suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      shortcuts={{ entries, sendBlocked: false, queued: false }}
      annotationCount={draftType === 'annotation' ? 1 : 0}
      attach={{ attachments, imageSupport: { allowed: true, reason: null }, onAddFiles: () => [], onRemoveAttachment: vi.fn() }}
      onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false} error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const shortcut = host.querySelector<HTMLButtonElement>('button[aria-label="检查 · 填入文字"]')!
    await act(() => {
      if (draftType === 'selection') {
        area.focus()
        area.setSelectionRange(1, 3)
      }
      shortcut.focus()
    })
    const preview = document.querySelector('[role="tooltip"]')
    expect(preview?.firstElementChild?.textContent).toBe(text)
    expect(preview?.textContent).toContain('填入文字')
    await act(() => shortcut.click())
    expect(area.value).toBe(draftType === 'selection' ? `abc${text}DEF` : text)
    expect(area.selectionStart).toBe((draftType === 'selection' ? 3 : 0) + text.length)
    expect(document.activeElement).toBe(area)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('压缩快捷标签只显示名称，预览和填入仍使用命令原文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const boundary = createRef<HTMLDivElement>()
  const onSend = vi.fn()
  const onCommand = vi.fn()
  const entries = [
    { id: 'compact', name: '压缩对话', text: '/compact', send: true },
    { id: 'prompt', name: '介绍压缩', text: '介绍 /compact', send: false },
  ]
  function Harness() {
    const [value, onChange] = useState('')
    return <Composer agent="codex" suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      shortcuts={{ entries, sendBlocked: false, queued: false }}
      slash={{ items: [], skills: [], knownSkills: [], onSkillsChange: vi.fn(), onCommand }}
      onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false} error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const shortcut = host.querySelector<HTMLButtonElement>('button[aria-label="压缩对话 · 填入文字"]')!
    expect(shortcut.textContent).toBe('压缩对话')
    expect(host.querySelector('button[aria-label="介绍压缩 · 填入文字"]')?.textContent).toBe('介绍压缩')
    await act(() => shortcut.focus())
    expect(document.querySelector('[role="tooltip"]')?.firstElementChild?.textContent).toBe('/compact')
    await act(() => shortcut.click())
    expect(area.value).toBe('/compact')
    expect(onCommand).not.toHaveBeenCalled()
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onCommand).toHaveBeenCalledExactlyOnceWith('compact')
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 空草稿用 Tab 填入提示词建议，发送仍走原来的操作', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn()
  const boundary = createRef<HTMLDivElement>()
  const suggestion = '继续跑测试'
  function Harness() {
    const [value, onChange] = useState('')
    return <Composer agent={agent} suggestionBoundaryRef={boundary} value={value} onChange={onChange}
      promptSuggestion={suggestion} onSend={onSend} onInterrupt={vi.fn()} running={false} sending={false}
      error={null} onClearError={vi.fn()} />
  }
  try {
    await act(() => root.render(<TooltipProvider><Harness /></TooltipProvider>))
    const textarea = host.querySelector('textarea')!
    const option = '[aria-label="填入建议：继续跑测试"]'
    expect(host.querySelector(option)).not.toBeNull()
    expect(textarea.value).toBe('')

    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(() => { textarea.dispatchEvent(tab) })
    expect(tab.defaultPrevented).toBe(true)
    expect(textarea.value).toBe(suggestion)
    expect(host.querySelector(option)).toBeNull()
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('原生命令写进输入框、打开菜单时刷新；计划模式常驻标识并可退出', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const setAccessMode = vi.fn()
  const address = { targetId: 'local', agent: 'claude', threadId: 't' } as const
  useCodex.setState({
    currentTargetId: 'local', currentThreadId: 't', setAccessMode,
    access: rememberAccessMode(rememberAccessMode(initial.access, address, 'auto'), address, 'plan'),
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onChange = vi.fn()
  const onOpen = vi.fn()
  const onCommand = vi.fn()
  function Typed() {
    const [value, setValue] = useState('')
    return (
      <Composer suggestionBoundaryRef={createRef<HTMLDivElement>()} agent="claude" value={value}
        onChange={(next) => { onChange(next); setValue(next) }}
        onSend={vi.fn()} onInterrupt={() => {}} running={false} sending={false} error={null} onClearError={() => {}}
        slash={{
          items: [
            { id: 'native:review', kind: 'native', name: 'review', description: '评审', argumentHint: '<文件>' },
            { id: 'skill:review-project', kind: 'skill', name: 'review-project', description: '评审项目', scope: 'repo' },
          ],
          skills: [], knownSkills: [], onSkillsChange: vi.fn(), onCommand, onOpen,
        }} />
    )
  }
  try {
    await act(() => root.render(<TooltipProvider><Typed /></TooltipProvider>))

    expect(host.querySelector('[role="status"]')?.textContent).toContain('计划模式')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="退出计划模式"]')!.click())
    expect(setAccessMode).toHaveBeenCalledWith(address, expect.any(Number), 'auto')
    expect(onOpen).not.toHaveBeenCalled()

    const area = host.querySelector('textarea')!
    await act(() => {
      // 走原生 setter，让 React 把这次赋值当作用户输入。
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '/rev')
      area.setSelectionRange(4, 4)
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onOpen).toHaveBeenCalledOnce()
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
    const skill = options.find((node) => node.textContent?.includes('/review-project'))
    expect(skill?.lastElementChild?.textContent).toBe('项目')
    const option = options.find((node) => node.textContent?.includes('<文件>'))!
    expect(option.textContent).toContain('<文件>')
    await act(() => option.click())
    expect(onChange).toHaveBeenLastCalledWith('/review ')
    expect(onCommand).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    useCodex.setState(initial, true)
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('运行中默认排队，支持右键选择与备用快捷键，保留手动设定的发送方式', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useRunningSend.getState()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onSend = vi.fn()
  const onInterrupt = vi.fn()
  const render = (value: string, patch: Partial<Pick<ComponentProps<typeof Composer>, 'agent' | 'running' | 'sending' | 'steerBlocked' | 'onScheduleSend'>> = {}) => act(() => root.render(
    <TooltipProvider>
      <Composer suggestionBoundaryRef={createRef<HTMLDivElement>()} agent="codex" value={value} onChange={() => {}}
        onSend={onSend} onInterrupt={onInterrupt} running sending={false} error={null} onClearError={() => {}} {...patch} />
    </TooltipProvider>,
  ))
  const enter = (options: KeyboardEventInit = {}) => act(() => {
    host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
  })
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const openSendMenu = (label: string) => act(() => {
    button(label)!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }))
  })
  const menuItem = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find((item) => item.firstElementChild?.textContent === label)
  try {
    await render('')
    expect(button('排队')).toBeNull()
    await act(() => button('停止运行')!.click())
    expect(onInterrupt).toHaveBeenCalledOnce()

    for (const agent of ['codex', 'claude', 'pi'] as const) {
      let finishStop!: () => void
      onInterrupt.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve }))
      await render('', { agent, sending: true })
      expect(button('停止运行')?.disabled).toBe(false)
      await act(() => button('停止运行')!.click())
      expect(button('正在中断')?.disabled).toBe(true)
      expect(button('正在中断')?.getAttribute('aria-busy')).toBe('true')
      await act(() => finishStop())
      expect(button('停止运行')?.disabled).toBe(false)
    }

    await render('补充')
    expect(button('停止运行')).not.toBeNull()
    await act(() => button('排队')!.click())
    await enter()
    await enter({ ctrlKey: true })
    expect(onSend.mock.calls.map(([, mode]) => mode)).toEqual(['queue', 'queue', 'steer'])

    onSend.mockClear()
    await openSendMenu('排队')
    expect(onSend).not.toHaveBeenCalled()
    expect(menuItem('排队')).toBeDefined()
    expect(menuItem('插入')).toBeDefined()
    await act(() => menuItem('引导')!.click())
    expect(onSend).toHaveBeenCalledWith('补充', 'steer')
    expect(button('排队')).not.toBeNull()

    onSend.mockClear()
    const onScheduleSend = vi.fn()
    await render('授权了', { agent: 'pi', onScheduleSend })
    expect(host.textContent).not.toContain('定时发送')
    await openSendMenu('排队')
    expect(menuItem('排队')).toBeDefined()
    const schedule = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === '定时发送')
    await act(() => schedule!.click())
    expect(onScheduleSend).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()

    await render('补充', { steerBlocked: true })
    await openSendMenu('排队')
    expect(menuItem('引导')?.getAttribute('aria-disabled')).toBe('true')
    await act(() => menuItem('插入')!.click())
    expect(onSend).toHaveBeenLastCalledWith('补充', 'immediate')

    await act(() => useRunningSend.setState({ preference: 'steer' }))
    await render('/project-check 补充')
    expect(button('引导')).not.toBeNull()
    await render('/goal')
    expect(button('排队')).not.toBeNull()

    onSend.mockClear()
    await act(() => useRunningSend.setState({ preference: 'interrupt' }))
    await render('补充')
    await act(() => button('插入')!.click())
    await act(() => useRunningSend.setState({ preference: 'queue' }))
    await enter()
    await enter({ ctrlKey: true })
    await render('补充', { running: false })
    await enter()
    await enter({ ctrlKey: true })
    expect(onSend.mock.calls.map(([, mode]) => mode)).toEqual(['immediate', 'queue', 'steer', 'queue'])
  } finally {
    await act(() => root.unmount())
    useRunningSend.setState(initial)
    host.remove()
    vi.unstubAllGlobals()
  }
})
