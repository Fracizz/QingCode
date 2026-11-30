// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { ThreadAttentionDialog } from './ThreadAttentionDialog'

vi.mock('../threadAttention', () => ({
  attentionScope: (desktopId: string, targetId: string) => JSON.stringify([desktopId, targetId]),
  useAttention: () => ({ '["phone-pair","remote"]': [{ agent: 'codex', threadId: 'cold', at: 1, approvals: 0, questions: 1, failed: false }],
    '["other-desktop","remote"]': [{ agent: 'codex', threadId: 'outside', at: 2, approvals: 0, questions: 1, failed: false }] }),
}))

it('手机只打开当前配对电脑下的冷缓存会话，失败保留入口并允许重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  const previous = useApp.getState()
  const openThread = vi.fn<typeof previous.openThread>().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const onClose = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: 'phone-pair', selectedTargetId: 'local', openThread,
      targets: [{ id: 'remote', kind: 'ssh', name: '远端', host: 'remote.test', port: 22, username: 'user', auth: { kind: 'agent' } }] })
    await act(() => root.render(<ThreadAttentionDialog onClose={onClose} />))
    const row = host.querySelector<HTMLButtonElement>('.qn-row-trigger')!
    expect(row.textContent).toContain('对话 cold')
    expect(host.textContent).not.toContain('outside')
    await act(() => row.click())
    expect(openThread).toHaveBeenCalledExactlyOnceWith('cold', 'codex', undefined, { targetId: 'remote' })
    expect(host.textContent).toContain('打开对话失败，请稍后重试')
    expect(onClose).not.toHaveBeenCalled()
    await act(() => row.click())
    expect(onClose).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    if (showModal) Object.defineProperty(dialog, 'showModal', showModal)
    else Reflect.deleteProperty(dialog, 'showModal')
    if (close) Object.defineProperty(dialog, 'close', close)
    else Reflect.deleteProperty(dialog, 'close')
    vi.unstubAllGlobals()
  }
})
