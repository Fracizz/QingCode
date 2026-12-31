// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { appendImageNote } from '@qn/codex-client'
import { restoreQueues, serializeQueues, type QueuedSend } from '../queuedSends'
import { useApp } from '../store'
import { clearToasts, useToasts } from '../toast'
import * as browserImages from '../browserImages'
import * as clipboard from '../clipboard'
import { QueuedMessages } from './QueuedMessages'

vi.mock('../browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserGateway')>(), browserBuild: true,
}))

it.each(['claude', 'codex', 'pi'] as const)('%s 切换线路后恢复原队列，不显示设备或手动继续提示', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const key = JSON.stringify(['desktop', 'local', agent, 'thread'])
  const connections = [{ id: 'desktop', name: '电脑', host: 'localhost', port: 38500, fp: 'ab'.repeat(32),
    token: 'mock-token', desktopName: '电脑', createdAt: 0 }]
  const raw = serializeQueues({ [key]: [{
    id: 'queued', text: '下一条', annotations: [], delegate: false, overrides: {}, attachments: [],
    relayPending: true, relaySession: 'session', relayAccepted: true, error: '电脑连接已切换，队列已暂停',
  }] }, connections)
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', selectedTargetId: 'local', selectedAgent: agent, selectedThreadId: 'thread',
        eventsConnected: true, queuedSends: restoreQueues(raw, connections, {}),
      })
      root.render(<QueuedMessages running canSteer />)
    })
    expect(host.textContent).toContain('下一条')
    expect(host.textContent).not.toMatch(/电脑|已暂停|继续发送/)
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it.each(['claude', 'codex', 'pi'] as const)('%s 运行中关闭暂停提示后仍能继续排队，不触发引导或插入', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const retry = vi.fn().mockResolvedValue(undefined)
  const steer = vi.fn()
  const insert = vi.fn()
  const key = JSON.stringify(['desktop', 'local', agent, 'thread'])
  const message: QueuedSend = {
    id: 'paused', text: '/project-check all', annotations: [], delegate: false, overrides: {}, attachments: [],
    error: '上一轮未完成，队列已暂停',
  }
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', selectedTargetId: 'local', selectedAgent: agent, selectedThreadId: 'thread',
        eventsConnected: true, queuedSends: { [key]: [message] },
        retryQueuedSend: retry, steerQueuedSend: steer, interruptQueuedSend: insert,
      })
      root.render(<QueuedMessages running canSteer />)
    })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click())
    expect(host.textContent).toContain('已暂停')
    expect(host.textContent).not.toContain('立即发送')
    const resume = [...host.querySelectorAll('button')].find((button) => button.textContent === '继续发送')!
    expect(resume.disabled).toBe(false)
    await act(() => resume.click())
    expect(retry).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(steer).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(resume.disabled).toBe(true)
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it('Codex 对话占用在队列内提示继续发送，并可复制原始错误', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const copy = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)
  const retry = vi.fn().mockResolvedValue(undefined)
  const threadId = '01a2c65c-a382-7e41-a308-0118fac41407'
  const key = JSON.stringify(['desktop', 'local', 'codex', threadId])
  const error = `thread ${threadId} already has an active writer`
  const message: QueuedSend = { id: 'pending', text: '待发送的正文', annotations: [], delegate: false, overrides: {}, attachments: [], error }
  const hint = () => host.querySelector('[role="status"]')?.textContent
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', selectedTargetId: 'local', selectedAgent: 'codex', selectedThreadId: threadId,
        eventsConnected: true, queuedSends: { [key]: [message] }, retryQueuedSend: retry,
      })
      root.render(<QueuedMessages running={false} canSteer={false} />)
    })
    expect(hint()).toContain('另一个 Codex 正在使用此对话')
    expect(host.textContent).toContain(message.text)
    expect(host.textContent).not.toContain(threadId)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="复制原始错误"]')!.click())
    expect(copy).toHaveBeenCalledExactlyOnceWith(error, expect.anything())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click())
    expect(hint()).toBeUndefined()
    const resume = [...host.querySelectorAll('button')].find((button) => button.textContent === '继续发送')!
    await act(() => resume.click())
    expect(retry).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(hint()).toContain('另一个 Codex 正在使用此对话')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('行内只留引导、更多、移除，新会话入口在更多面板中且需确认后发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const prototype = HTMLDialogElement.prototype
  const methods = Object.getOwnPropertyDescriptors(prototype)
  const execCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
  const copySelection = vi.fn()
  const copy = vi.fn((command: string) => {
    const selected = document.activeElement
    if (command !== 'copy' || !(selected instanceof HTMLTextAreaElement) || !selected.closest('dialog[open]')) return false
    copySelection(selected.value, selected.selectionStart, selected.selectionEnd)
    return true
  })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: copy })
  Object.defineProperties(prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const release = vi.fn()
  const send = vi.fn().mockResolvedValue(true)
  const save = vi.fn().mockResolvedValue(true)
  const retry = vi.fn().mockResolvedValue(undefined)
  const remove = vi.fn()
  let finishSteer: (sent: boolean) => void = () => {}
  const steer = vi.fn(() => new Promise<boolean>((resolve) => { finishSteer = resolve }))
  const message: QueuedSend = {
    id: 'message', text: '排队正文 /plan 继续 /review', annotations: [], delegate: false, overrides: {}, attachments: [
      { type: 'skill', name: 'review', path: '/review/SKILL.md' },
      { type: 'skill', name: 'plan', path: '/plan/SKILL.md' },
    ],
  }
  const skillOnly = { ...message, id: 'skill-only', text: '' }
  const plain = { ...message, id: 'plain', text: '/compact', attachments: [] }
  const relayed = { relayAccepted: true, relaySession: 'relay', relayPending: true } as const
  const slashMessage = { ...plain, id: 'slash-message', text: '/project-check 补充说明', ...relayed }
  const compact = { ...plain, id: 'compact', compact: true }
  const image = { type: 'image', url: 'data:image/png;base64,AA==' } as const
  const imageMessage = { ...plain, id: 'with-image', text: appendImageNote('看 [shot.png]', ['shot.png']), attachments: [image] }
  const key = (agent: string) => JSON.stringify(['desktop', 'local', agent, 'thread'])
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent) === text)!
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', selectedTargetId: 'local', selectedAgent: 'codex', selectedThreadId: 'thread',
        eventsConnected: true, queuedSends: { [key('codex')]: [message, skillOnly, compact, plain, imageMessage], [key('claude')]: [{ ...message, ...relayed }, slashMessage] },
        beginQueuedEdit: () => release, editQueuedSend: save, sendQueuedInNewThread: send, removeQueuedSend: remove,
        retryQueuedSend: retry, steerQueuedSend: steer,
      })
      root.render(<QueuedMessages running canSteer />)
    })
    const [body, skillPreview, compactPreview, plainPreview] = host.querySelectorAll('li p')
    expect(body?.textContent).toBe(message.text)
    expect(skillPreview?.textContent).toBe('/review /plan')
    expect(compactPreview!.querySelector('code.qn-inline-code')?.textContent).toBe('/compact')
    expect(compactPreview!.textContent).toBe('/compact')
    expect(compactPreview!.parentElement!.querySelectorAll('button:not([data-queue-grip])')).toHaveLength(1)
    expect(plainPreview?.textContent).toBe('/compact')
    expect(plainPreview!.querySelector('code')).toBeNull()
    expect(plainPreview?.parentElement?.querySelector<HTMLButtonElement>('.qn-queue-steer')?.disabled).toBe(true)
    expect([...host.querySelectorAll('li button')].slice(0, 4)
      .map((item) => item.getAttribute('aria-label') ?? item.textContent))
      .toEqual(['拖动调整排队顺序', '引导', '更多操作', '移除排队消息 1'])
    await act(() => button('引导').click())
    expect(steer).toHaveBeenCalledExactlyOnceWith(message.id)
    expect(host.querySelector('[role="status"]')?.textContent).toBe('发送中')
    expect(button('引导').disabled).toBe(true)
    await act(() => finishSteer(false))
    expect(button('引导').disabled).toBe(false)
    await act(() => button('更多操作').click())
    expect(host.querySelector('dialog blockquote')?.textContent).toBe(message.text)
    expect([...host.querySelectorAll('dialog button')].map((item) => item.textContent))
      .toEqual(expect.arrayContaining(['引导', '插入']))
    await act(() => button('新对话开始').click())
    expect(host.querySelector('dialog')?.textContent).toContain('从空白对话开始')
    expect(host.querySelector('dialog')?.textContent).toContain(message.text)
    await act(() => button('取消').click())
    expect(release).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()

    await act(() => button('更多操作').click())
    await act(() => button('新对话继续').click())
    expect(host.querySelector('dialog')?.textContent).toContain('首轮仍在运行时使用已保存的内容')
    expect(send).not.toHaveBeenCalled()
    await act(() => button('在新对话发送').click())
    expect(release).toHaveBeenLastCalledWith(false)
    expect(send).toHaveBeenCalledExactlyOnceWith('message', 'continue')

    await act(() => useApp.setState({ selectedAgent: 'claude' }))
    expect(host.querySelector('summary')?.textContent).toBe('2 条消息排队')
    const claudeSteerButtons = [...host.querySelectorAll<HTMLButtonElement>('li .qn-queue-steer')]
    expect(claudeSteerButtons).toHaveLength(2)
    expect(claudeSteerButtons.every((item) => !item.disabled)).toBe(true)
    await act(() => claudeSteerButtons[1]!.click())
    expect(steer).toHaveBeenLastCalledWith(slashMessage.id)
    await act(() => finishSteer(false))
    await act(() => button('更多操作').click())
    const actionSheet = host.querySelector('dialog')!
    expect(Array.from(actionSheet.querySelectorAll('button')).find((item) => item.textContent === '引导')?.disabled).toBe(false)
    await act(() => button('新对话继续').click())
    expect(host.querySelector('dialog')?.textContent).toContain('首轮仍在运行时使用已保存的内容')
    expect(button('在新对话发送').disabled).toBe(false)

    await act(() => button('在新对话发送').click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('message', 'continue')

    await act(() => useApp.setState({ eventsConnected: false }))
    expect(host.querySelector('summary')?.textContent).toContain('等待重连')
    expect(button('移除排队消息 1').disabled).toBe(true)
    expect(button('移除排队消息 2').disabled).toBe(true)
    const relayMenu = host.querySelectorAll<HTMLButtonElement>('button[aria-label="更多操作"]')[1]!
    expect(relayMenu.disabled).toBe(false)
    await act(() => relayMenu.click())
    expect(host.querySelector('dialog blockquote')?.textContent).toBe(slashMessage.text)
    expect(host.querySelector('dialog')?.textContent).toContain('重连后可修改队列。')
    expect(host.textContent).not.toContain('代发')
    expect(button('重新编辑').disabled).toBe(true)
    expect(button('新对话开始').disabled).toBe(true)
    await act(() => button('关闭').click())
    await act(() => useApp.setState({ eventsConnected: true }))

    await act(() => useApp.setState({ selectedAgent: 'codex' }))
    const skillOnlyMenu = host.querySelectorAll<HTMLButtonElement>('button[aria-label="更多操作"]')[1]!
    await act(() => skillOnlyMenu.click())
    await act(() => button('重新编辑').click())
    expect(host.querySelector('textarea')?.value).toBe('/review /plan')
    expect(button('保存').disabled).toBe(true)
    const copyButton = button('复制')
    expect(copyButton.nextElementSibling).toBe(button('取消'))
    const textarea = host.querySelector('textarea')!
    const draft = '/review\n补充说明'
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, draft)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const releasesBeforeCopy = release.mock.calls.length
    await act(() => { copyButton.focus(); copyButton.click() })
    expect(copy).toHaveBeenCalledExactlyOnceWith('copy')
    expect(copySelection).toHaveBeenCalledExactlyOnceWith(draft, 0, draft.length)
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制', tone: 'ok' }])
    expect(copyButton.closest('dialog')?.open).toBe(true)
    expect(document.activeElement).toBe(copyButton)
    expect(textarea.value).toBe(draft)
    expect(save).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(releasesBeforeCopy)
    await act(() => button('取消').click())

    const imageMenu = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="更多操作"]')].at(-1)!
    await act(() => imageMenu.click())
    await act(() => button('重新编辑').click())
    expect(host.querySelector('img[alt="shot.png"]')?.getAttribute('src')).toBe(image.url)
    const reference = host.querySelector<HTMLElement>('[role="button"][data-inline-code="[shot.png]"]')!
    await act(() => reference.click())
    expect(host.querySelectorAll('dialog[open]')).toHaveLength(2)
    const viewer = [...host.querySelectorAll('dialog[open]')].at(-1)!
    await act(() => viewer.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    await act(() => button('移除 shot.png').click())
    expect(host.querySelector('textarea')?.value).toBe('看')
    await act(() => button('保存').click())
    expect(save).toHaveBeenCalledExactlyOnceWith('with-image', '看', undefined, [0], [])

    await act(() => imageMenu.click())
    await act(() => button('重新编辑').click())
    const added = { name: 'shot.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AQ==' }
    const prepare = vi.spyOn(browserImages, 'prepareBrowserImages').mockResolvedValue({
      images: [added], skipped: 0, overLimit: 0, heifUnsupported: 0,
    })
    try {
      const field = host.querySelector('textarea')!
      await act(() => {
        field.setSelectionRange(field.value.length, field.value.length)
        const paste = new Event('paste', { bubbles: true, cancelable: true })
        const files = [new File(['p'], 'shot.png', { type: 'image/png' })]
        Object.defineProperty(paste, 'clipboardData', { value: { files, getData: () => '' } })
        field.dispatchEvent(paste)
        expect(paste.defaultPrevented).toBe(true)
      })
      expect(field.value).toBe('看 [shot.png] [shot-2.png]')
      await act(() => button('保存').click())
      expect(save).toHaveBeenLastCalledWith('with-image', field.value, undefined, [], [{ ...added, name: 'shot-2.png' }])
    } finally {
      prepare.mockRestore()
    }

    expect(button('立即发送')).toBeUndefined()
    await act(() => root.render(<QueuedMessages running={false} canSteer={false} />))
    expect(button('引导')).toBeUndefined()
    expect(host.querySelectorAll('li .qn-queue-steer')).toHaveLength(1)
    let finishRetry = () => {}
    retry.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRetry = resolve }))
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(button('立即发送').disabled).toBe(false)
    await act(() => button('立即发送').click())
    expect(retry).toHaveBeenCalledExactlyOnceWith(message.id)
    expect(host.querySelector('[role="status"]')?.textContent).toBe('发送中')
    expect(host.querySelector('[role="status"] .qn-spin')).not.toBeNull()
    expect(button('移除排队消息 1').disabled).toBe(false)
    await act(() => button('移除排队消息 1').click())
    expect(remove).toHaveBeenCalledExactlyOnceWith(message.id)
    await act(() => finishRetry())
    await act(() => useApp.setState({ eventsConnected: true }))
    const archiveError = 'session thread is archived. Run `codex unarchive thread` to unarchive it first.'
    await act(() => useApp.setState({ queuedSends: { [key('codex')]: [{ ...message, error: archiveError }] } }))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('对话已归档')
    expect(host.textContent).not.toContain('codex unarchive')
    expect(button('继续发送')).toBeUndefined()
    await act(() => button('关闭提示').click())
    expect(host.textContent).not.toContain('对话已归档')
    expect(host.textContent).toContain('已暂停')
    await act(() => button('恢复并发送').click())
    expect(retry).toHaveBeenLastCalledWith(undefined, true)
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(button('恢复并发送').disabled).toBe(true)
  } finally {
    await act(() => root.unmount())
    for (const name of ['showModal', 'close']) {
      if (methods[name]) Object.defineProperty(prototype, name, methods[name])
      else Reflect.deleteProperty(prototype, name)
    }
    host.remove()
    if (execCommand) Object.defineProperty(document, 'execCommand', execCommand)
    else Reflect.deleteProperty(document, 'execCommand')
    clearToasts()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})
