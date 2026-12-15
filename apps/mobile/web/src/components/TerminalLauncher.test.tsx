// @vitest-environment jsdom
import { act, useContext, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { closeTerminalLaunch, focusTerminal, TerminalLaunchSending, useTerminalLaunch } from '../terminalLaunch'
import type { Project } from '../types'
import { TerminalLauncher } from './TerminalLauncher'

const panel = vi.hoisted(() => ({ mounts: 0, unmounts: 0, busy: true, report: undefined as undefined | ((busy: boolean) => void) }))

vi.mock('./TerminalPanel', () => ({
  // 代替真实终端页：挂载期间上报一次发送，可由测试结束发送。
  TerminalPanel: function FakePanel() {
    const report = useContext(TerminalLaunchSending)
    const token = useRef({})
    useEffect(() => {
      panel.mounts++
      panel.report = (busy) => report?.(token.current, busy)
      panel.report(panel.busy)
      return () => {
        panel.unmounts++
        report?.(token.current, false)
      }
    }, [report])
    return <p>终端内容</p>
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  useTerminalLaunch.setState({ request: null, background: [] })
})

it('发送中离开终端页时转入后台继续，结束后才卸载', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const methods = Object.fromEntries((['show', 'showModal', 'close'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(dialog, name)]))
  Object.defineProperties(dialog, {
    show: { configurable: true, value(this: HTMLDialogElement) { this.open = true; this.dataset.mode = 'show' } },
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; this.dataset.mode = 'modal' } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  useApp.setState({ activeId: 'd1' })
  const host = document.createElement('div')
  const root = createRoot(host)
  const project = { id: 'p1', targetId: 't1', name: 'app' } as Project
  try {
    await act(async () => {
      focusTerminal('d1', project, 'term1')
      root.render(<TerminalLauncher />)
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(host.textContent).toContain('终端内容')
    expect(host.querySelector('dialog')?.dataset.mode).toBe('modal')

    await act(() => closeTerminalLaunch())
    // 同一实例转为不可见的非模态页，发送不被卸载打断。
    expect(panel).toMatchObject({ mounts: 1, unmounts: 0 })
    expect(host.querySelector('dialog')?.dataset).toMatchObject({ mode: 'show', background: '' })

    // 再次打开同一项目时先等后台发送结束，避免同一终端出现两个订阅。
    await act(() => focusTerminal('d1', project, 'term1'))
    expect(host.textContent).toContain('正在完成上一条消息的发送')
    expect(panel.mounts).toBe(1)

    await act(() => panel.report!(false))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(panel).toMatchObject({ mounts: 2, unmounts: 1 })
    expect(host.querySelectorAll('dialog')).toHaveLength(1)

    // 空闲时关闭直接卸载。
    await act(() => panel.report!(false))
    await act(() => closeTerminalLaunch())
    expect(host.querySelectorAll('dialog')).toHaveLength(0)
    expect(panel.unmounts).toBe(2)
  } finally {
    act(() => root.unmount())
    for (const [name, descriptor] of Object.entries(methods)) {
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else delete (dialog as unknown as Record<string, unknown>)[name]
    }
  }
})
