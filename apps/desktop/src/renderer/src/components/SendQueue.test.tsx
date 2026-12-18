// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { appendImageNote, CodexRpc, type UserInput } from '@qn/codex-client'
import { subscribeOpen } from '../features/workspace/openers'
import { sessionKey } from '../lib/agents'
import { BackendCodexTransport } from '../lib/codexTransport'
import { pendingSendKey, useCodex } from '../store/codex'
import { SendQueue, newThreadActions } from './SendQueue'
import { SharedTooltip } from './SharedTooltip'

vi.mock('./ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ui')>(),
  IconButton: ({ label, size: _size, tooltip: _tooltip, ...props }: ComponentProps<'button'> & {
    label: string
    size?: string
    tooltip?: boolean
  }) => <button type="button" aria-label={label} {...props} />,
}))

it('排队消息可预览图片和附件，技能只显示命令文本', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const chat = { targetId: 'remote', agent: 'codex', threadId: 'thread' } as const
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l7sAAAAASUVORK5CYII='
  const secondImage = 'data:image/png;base64,AQ=='
  const notePath = '/tmp/note#1.txt'
  const openFile = vi.fn()
  const stopListening = subscribeOpen(openFile)
  const remove = vi.fn()
  const body = '排队正文 /review 继续 [image.png]'
  const text = appendImageNote(body, ['image.png', 'image-2.png'])
  const previous = useCodex.getState()
  useCodex.setState({ currentTargetId: chat.targetId, currentCwd: '/work', removePendingSend: remove, pendingSends: {
    [pendingSendKey(chat)]: [{ id: 1, text, overrides: {}, input: [
      { type: 'text', text, text_elements: [] },
      { type: 'image', url: image },
      { type: 'mention', name: 'note#1.txt', path: notePath },
      { type: 'image', url: secondImage },
      { type: 'skill', name: 'review', path: '.codex/skills/review/SKILL.md' },
    ] }, { id: 2, text: '', overrides: {}, input: [{ type: 'image', url: image }] },
    { id: 3, text: '/compact', overrides: {}, input: [], compact: true },
    { id: 4, text: '/compact', overrides: {}, input: [{ type: 'text', text: '/compact', text_elements: [] }] },
    { id: 5, text: '', overrides: {}, input: [{ type: 'skill', name: 'review', path: '.codex/skills/review/SKILL.md' }], sending: true }],
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true })
  const close = vi.fn(function (this: HTMLDialogElement) { this.open = false })
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value: showModal },
    close: { configurable: true, value: close },
  })
  try {
    await act(() => root.render(<><SharedTooltip /><SendQueue {...chat} running onEdit={() => false} /></>))
    const [row, imageOnly, command, plain, skillOnly] = Array.from(host.querySelectorAll('li'))
    const thumbnail = row!.querySelector<HTMLButtonElement>('[aria-label="查看图片 1"]')!
    const secondThumbnail = row!.querySelector<HTMLButtonElement>('[aria-label="查看图片 2"]')!
    const preview = row?.querySelector<HTMLSpanElement>('span.truncate')
    expect(preview?.textContent).toBe(body)
    expect(preview?.dataset.qnTip).toBe(body)
    expect(preview?.dataset.qnTipSize).toBe('compact')
    expect(preview?.dataset.qnTipAlign).toBe('start')
    expect(thumbnail.textContent).toBe('图片 1')
    expect(thumbnail.querySelector('img')?.getAttribute('src')).toBe(image)
    expect(thumbnail.hasAttribute('title')).toBe(false)
    expect(secondThumbnail.textContent).toBe('图片 2')
    expect(row!.textContent).not.toContain('附图编号')
    expect(imageOnly?.querySelector('button[aria-haspopup="dialog"]')).not.toBeNull()
    expect(imageOnly?.textContent).not.toContain('附件或技能')
    expect(command!.querySelector('code.qn-inline-code')?.textContent).toBe('/compact')
    expect(command!.textContent).toBe('/compact')
    expect(command!.querySelectorAll('button:not([data-queue-grip])')).toHaveLength(1)
    expect(plain!.querySelector('code')).toBeNull()
    expect(skillOnly!.querySelector('span.truncate')?.textContent).toBe('/review')
    expect(host.querySelector('[aria-label="查看技能 review"]')).toBeNull()

    await act(() => thumbnail.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('图片 1 · [image.png]')
    await act(() => secondThumbnail.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('图片 2 · [image-2.png]')
    await act(() => thumbnail.click())
    expect(showModal).toHaveBeenCalledOnce()
    const dialog = row!.querySelector('dialog[open]')!
    expect(dialog.querySelector('[aria-label="图片位置"]')?.textContent).toBe('1 / 2')
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.click())
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(secondImage)
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
    expect(close).toHaveBeenCalledOnce()
    await act(() => imageOnly!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click())
    expect(imageOnly!.querySelector('dialog[open] [aria-label="切换图片"]')).toBeNull()
    await act(() => imageOnly!.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
    row!.querySelector<HTMLButtonElement>('[aria-label="打开附件 note#1.txt"]')!.click()
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ kind: 'file', targetId: chat.targetId, path: notePath })
    expect(remove).not.toHaveBeenCalled()
    expect(row!.querySelector<HTMLButtonElement>('[aria-label="移除排队消息"]')?.disabled).toBe(false)
    expect(skillOnly!.querySelector<HTMLButtonElement>('[aria-label="移除排队消息"]')?.disabled).toBe(true)
    command!.querySelector<HTMLButtonElement>('[aria-label="移除排队消息"]')!.click()
    expect(remove).toHaveBeenCalledExactlyOnceWith(chat, 3)
  } finally {
    await act(() => root.unmount())
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
    host.remove()
    stopListening()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 的排队消息可在主区开始，或在主区和侧边继续', (agent) => {
  expect(newThreadActions(agent).map(({ mode }) => mode)).toEqual(['start', 'continue', 'side-continue'])
})

it.each(['claude', 'codex', 'pi'] as const)('%s 可引导带技能和斜杠正文的排队消息', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useCodex.getState()
  const chat = { targetId: 'remote', agent, threadId: 'thread' }
  const key = sessionKey(chat.targetId, agent)
  const transport = new BackendCodexTransport(chat.targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const steerPendingSend = vi.fn().mockResolvedValue(true)
  const text = '补充说明 /review'
  const body: UserInput = { type: 'text', text, text_elements: [] }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => {
      useCodex.setState({
        steerPendingSend,
        sessions: { [key]: {
          key, targetId: chat.targetId, agent, rpc: new CodexRpc(transport), transport,
          state: { threads: { [chat.threadId]: {
            id: chat.threadId, status: 'running', activeTurnId: 'turn', items: [], pendingApprovals: [],
          } } },
          threadsAwaitingResume: new Set(), opened: true, openedConfig: { directory: undefined, accessModes: true },
          opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
        } },
        pendingSends: {
          [pendingSendKey(chat)]: [
            { id: 1, text, overrides: {}, input: [body, { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' }] },
            { id: 2, text: '/project-check', overrides: {}, input: [{ ...body, text: '/project-check' }] },
          ],
        },
      })
      root.render(<SendQueue {...chat} running onEdit={() => false} />)
    })
    const [withSkill, plain] = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent === '引导')
    expect(withSkill?.getAttribute('aria-disabled')).toBe('false')
    expect(plain?.getAttribute('aria-disabled')).toBe('false')
    await act(() => {
      withSkill?.click()
      plain?.click()
    })
    expect(steerPendingSend.mock.calls).toEqual([[chat, 1], [chat, 2]])
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})

it('首轮运行时可选择新对话继续，取消后焦点返回菜单', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = useCodex.getState()
  const chat = { targetId: 'remote', agent: 'codex', threadId: 'thread' } as const
  const release = vi.fn()
  const holdPendingSend = vi.fn(() => release)
  const sendPendingInNewThread = vi.fn()
  useCodex.setState({ holdPendingSend, sendPendingInNewThread, pendingSends: {
    [pendingSendKey(chat)]: [{ id: 1, text: '接着做', overrides: {}, input: [] }],
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SendQueue {...chat} running allowNewThread onEdit={() => false} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    expect(host.querySelector('button[aria-label="新对话继续"]')).toBeNull()
    await act(() => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const actions = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(actions.map((action) => action.textContent)).toEqual(['重新编辑', '新对话开始', '新对话继续', '侧边栏继续'])
    await act(() => actions.find((action) => action.textContent === '新对话继续')!.click())
    expect(holdPendingSend).toHaveBeenCalledExactlyOnceWith(chat, 1)
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe('新对话继续')
    expect(dialog.textContent).toContain('首轮仍在运行时使用已保存的内容')
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.find((button) => button.textContent === '在新对话发送')?.disabled).toBe(false)
    await act(() => buttons.find((button) => button.textContent === '取消')!.click())
    expect(release).toHaveBeenCalledExactlyOnceWith(true)
    expect(sendPendingInNewThread).not.toHaveBeenCalled()
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).toBe(trigger)) })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 选择侧边栏继续时直接发送，不弹确认框', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = useCodex.getState()
  const chat = { targetId: 'remote', agent, threadId: 'thread' } as const
  const holdPendingSend = vi.fn(() => vi.fn())
  const sendPendingInNewThread = vi.fn(async () => true)
  useCodex.setState({ holdPendingSend, sendPendingInNewThread, pendingSends: {
    [pendingSendKey(chat)]: [{ id: 1, text: '接着做', overrides: {}, input: [] }],
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SendQueue {...chat} running allowNewThread onEdit={() => false} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    await act(() => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const side = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((action) => action.textContent === '侧边栏继续')!
    await act(() => side.click())
    expect(sendPendingInNewThread).toHaveBeenCalledExactlyOnceWith(chat, 1, 'side-continue')
    expect(holdPendingSend).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})
