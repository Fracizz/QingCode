// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { HostKeyDialog } from './HostKeyDialog'

it('仅指纹变化时提示可能换机和手动清理项目，默认仍聚焦取消', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const prompt = { host: '192.0.2.16', port: 22, fingerprint: 'SHA256:new', promptId: 'test' }
  const respond = vi.fn()
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  try {
    await act(() => root.render(<HostKeyDialog prompt={{ ...prompt, kind: 'new' }} onRespond={respond} />))
    expect(dialog().textContent).not.toContain('项目管理')

    await act(() => root.render(<HostKeyDialog key="changed"
      prompt={{ ...prompt, kind: 'changed', previous: 'SHA256:old' }} onRespond={respond} />))
    const text = dialog().textContent
    for (const value of ['192.0.2.16:22', 'SHA256:old', 'SHA256:new', '换机', '中间人攻击', '项目和信任', '项目管理']) {
      expect(text).toContain(value)
    }
    expect(respond).not.toHaveBeenCalled()
    const cancel = dialog().querySelector('button')!
    expect(cancel.textContent).toBe('取消')
    expect(document.activeElement).toBe(cancel)
    await act(() => cancel.click())
    expect(respond).toHaveBeenCalledExactlyOnceWith(false)
  } finally {
    await act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
