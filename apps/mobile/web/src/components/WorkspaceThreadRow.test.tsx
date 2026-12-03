// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { clearToasts, useToasts } from '../toast'
import type { Connection } from '../types'
import { ARCHIVE_ACTION_WIDTH } from '../threadSwipe'
import { threadPreferenceKey, useWorkspace, type WorkspaceThread } from '../workspace'
import { WorkspaceThreadRow } from './WorkspaceHome'

it.each([
  { agent: 'codex', path: '/home/demo/.codex/sessions/session.jsonl', retry: false },
  { agent: 'codex', path: null, retry: false },
  { agent: 'pi', path: 'D:\\pi sessions\\thread.jsonl', retry: true },
  { agent: 'claude', path: null, retry: false },
] as const)('在列表菜单读取 $agent 对话存储路径 $path', async ({ agent, path, retry }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const readStoragePath = vi.fn().mockResolvedValue(path)
  const writeText = vi.fn().mockResolvedValue(undefined)
  if (retry) writeText.mockRejectedValueOnce(new DOMException('Requires a user gesture', 'NotAllowedError'))
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value })
    return { name, descriptor }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const thread: WorkspaceThread = {
    id: 'thread', targetId: 'remote', projectId: 'project', agent, title: '历史对话', preview: '', cwd: '/project', updatedAt: 0,
  }
  const onOpen = vi.fn()
  const copy = () => [...host.querySelectorAll('dialog button')].find((item) => item.textContent === '复制对话存储路径') as HTMLButtonElement | undefined
  try {
    useApp.setState({ activeId: 'desktop', readStoragePath })
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    if (agent === 'claude') {
      expect(copy()).toBeUndefined()
      expect(readStoragePath).not.toHaveBeenCalled()
      return
    }
    await act(() => copy()!.click())
    expect(readStoragePath).toHaveBeenCalledExactlyOnceWith('remote', thread)
    if (!path) {
      expect(writeText).not.toHaveBeenCalled()
      expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ message: '当前对话没有可用的存储路径', tone: 'warn' }))
      return
    }
    if (retry) {
      expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ tone: 'error' }))
      await act(() => copy()!.click())
      expect(readStoragePath).toHaveBeenCalledTimes(1)
    }
    expect(writeText).toHaveBeenLastCalledWith(path)
    expect(host.querySelector('dialog')).toBeNull()
    expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ message: '已复制对话存储路径', tone: 'ok' }))
    expect(onOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
    useApp.setState({ activeId: app.activeId, readStoragePath: app.readStoragePath })
    vi.unstubAllGlobals()
  }
})

it('按标题和摘要各自的宽度隐藏被截断的重复摘要，调整宽度后恢复', async () => {
  const shared = '[image.png] 主题适配 评估方案'
  const thread: WorkspaceThread = {
    id: 'thread', title: `${shared}设计细节和验收`, preview: `${shared} 红框部分没对齐`, cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent: 'codex',
  }
  const host = document.createElement('div')
  const root = createRoot(host)
  const widthOf = (text: string) => [...text].length * 10
  let titleWidth = widthOf(shared + '…')
  let previewWidth = widthOf(thread.preview)
  let resize: () => void = () => {}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    constructor(update: () => void) { resize = update }
    observe() {}
    disconnect() {}
  })
  const clientWidth = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('qn-thread-preview') ? previewWidth : titleWidth
  })
  const scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return widthOf(this.textContent ?? '')
  })
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    font: '', measureText: (text: string) => ({ width: widthOf(text) }),
  }) as CanvasRenderingContext2D)

  try {
    const onOpen = vi.fn()
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    const preview = host.querySelector('.qn-thread-preview')!
    expect(preview.getAttribute('aria-hidden')).toBe('true')

    titleWidth = widthOf(shared + '设…')
    await act(() => resize())
    expect(preview.getAttribute('aria-hidden')).toBeNull()

    // 预览里的空格后面的字也必须能显示，只露出空格时仍是重复的。
    previewWidth = widthOf(shared + ' …')
    await act(() => resize())
    expect(preview.getAttribute('aria-hidden')).toBe('true')

    await act(() => root.render(<WorkspaceThreadRow thread={{ ...thread, preview: '独立的首条消息' }} onOpen={onOpen} />))
    expect(preview.getAttribute('aria-hidden')).toBeNull()
    expect(preview.textContent).toBe('独立的首条消息')
  } finally {
    await act(() => root.unmount())
    context.mockRestore()
    scrollWidth.mockRestore()
    clientWidth.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('左滑后第一次轻点归档立即提交，滚动和补发的 click 不会重复提交', async () => {
  const app = useApp.getState()
  const thread: WorkspaceThread = {
    id: 'thread', title: '历史对话', preview: '', cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent: 'codex',
  }
  let finishArchive!: () => void
  const reply = new Promise<void>((resolve) => { finishArchive = resolve })
  const archiveConversation = vi.fn().mockReturnValueOnce(reply).mockResolvedValue(undefined)
  const onOpen = vi.fn()
  useApp.setState({ activeId: 'desktop', archiveConversation })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')

  function touch(button: HTMLButtonElement, type: string, x: number, y: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
    Object.assign(event, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    button.dispatchEvent(event)
  }

  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    const [row, archive] = host.querySelectorAll('button')
    if (!row || !archive) throw new Error('缺少对话或归档按钮')
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => archive })

    await act(() => {
      row.focus()
      touch(row, 'pointerdown', 190, 30)
      touch(row, 'pointermove', 100, 30)
      touch(row, 'pointerup', 100, 30)
    })
    expect(row.style.transform).toBe(`translateX(-${ARCHIVE_ACTION_WIDTH}px)`)

    await act(() => {
      touch(archive, 'pointerdown', 190, 30)
      touch(archive, 'pointermove', 190, 55)
      touch(archive, 'pointerup', 190, 30)
    })
    expect(archiveConversation).toHaveBeenCalledTimes(0)

    await act(() => {
      touch(archive, 'pointerdown', 190, 30)
      row.blur()
    })
    expect(row.style.transform).toBe(`translateX(-${ARCHIVE_ACTION_WIDTH}px)`)
    await act(() => touch(archive, 'pointerup', 190, 30))
    expect(archiveConversation).toHaveBeenCalledExactlyOnceWith('local', thread)
    expect(archive.textContent).toBe('归档中…')
    expect(onOpen).toHaveBeenCalledTimes(0)

    await act(async () => finishArchive())
    await act(() => {
      archive.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(archiveConversation).toHaveBeenCalledTimes(1)

    await act(() => {
      archive.focus()
      archive.click()
    })
    expect(archiveConversation).toHaveBeenCalledTimes(2)
  } finally {
    finishArchive()
    await act(() => root.unmount())
    host.remove()
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
    useApp.setState({ activeId: app.activeId, archiveConversation: app.archiveConversation })
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', source: 'list' },
  { agent: 'claude', source: 'preference' },
  { agent: 'pi', source: 'preference' },
] as const)('分支对话在时间旁显示分支标记（$agent，来源 $source）', async ({ agent, source }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: WorkspaceThread = {
    id: 'branch', title: '原对话 (2)', preview: '', cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent,
  }
  const previous = { app: useApp.getState().activeId, connections: useApp.getState().connections, preferences: useWorkspace.getState().preferences }
  const host = document.createElement('div')
  const root = createRoot(host)
  const marker = () => host.querySelector('[aria-label="聊天分支"].lucide-git-branch')

  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={() => {}} />))
    expect(marker()).toBeNull()
    if (source === 'list') {
      await act(() => root.render(<WorkspaceThreadRow thread={{ ...thread, forkedFrom: 'source' }} onOpen={() => {}} />))
    } else {
      await act(() => {
        // 偏好只对证书指纹一致的电脑生效。
        useApp.setState({ activeId: 'desktop', connections: [{ id: 'desktop', fp: 'fp' } as Connection] })
        useWorkspace.setState({ preferences: { desktop: {
          fp: 'fp', projectOrders: {}, threads: { [threadPreferenceKey('local', agent, 'branch')]: { forked: true } },
        } } })
      })
    }
    expect(marker()).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    useApp.setState({ activeId: previous.app, connections: previous.connections })
    useWorkspace.setState({ preferences: previous.preferences })
    vi.unstubAllGlobals()
  }
})
