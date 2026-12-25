// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { parseMobileAgents } from '../agents'
import { setGateway, type Gateway } from '../client'
import { useApp } from '../store'
import { MessageLink } from './MessageLink'
import { PreviewButton, PreviewScope } from './WebPreview'

it('旧网关隐藏入口，新网关从命令地址和消息链接打开，切换连接后仍向原网关释放', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const saved = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connection = { id: 'desktop', fp: 'fp', name: 'computer', desktopName: 'computer', host: 'hub', port: 443, createdAt: 0 }
  const rpc = vi.fn(async (_target, _method, params) => params.action === 'open' ? { id: 'session' } : { image: 'YQ==' })
  setGateway({ rpc } as unknown as Gateway)
  const dialogs = HTMLDialogElement.prototype
  const methods = { showModal: dialogs.showModal, close: dialogs.close }
  Object.assign(dialogs, { showModal() {}, close() {} })
  try {
    useApp.setState({ activeId: connection.id, connections: [connection], agentSettings: parseMobileAgents({ terminalEnabled: true }) })
    await act(() => root.render(<PreviewScope project={{ id: 'p', targetId: 'hub' }} urls={['http://0.0.0.0:5173/']}>
      <PreviewButton /><MessageLink link={{ kind: 'web', href: 'http://localhost:3000/page' }}>dev</MessageLink>
    </PreviewScope>))
    const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="预览开发服务"]')
    expect(button()).toBeNull()
    await act(() => useApp.setState({ agentSettings: parseMobileAgents({ webPreview: true, terminalEnabled: true }) }))
    await act(() => button()!.click())
    await act(() => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((el) => el.textContent?.includes('5173'))!.click())
    expect(rpc).toHaveBeenCalledWith(connection, 'mobile.preview', { action: 'open', targetId: 'hub', projectId: 'p', address: 'http://localhost:5173/' })
    expect(host.querySelector('dialog img')).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    await act(() => host.querySelector('a')!.click())
    expect(rpc).toHaveBeenCalledWith(connection, 'mobile.preview', expect.objectContaining({ address: 'http://localhost:3000/page' }))
    await act(() => useApp.setState({ activeId: null }))
    expect(rpc.mock.calls.filter(([dest, , params]) => dest.id === connection.id && params.action === 'close')).toHaveLength(2)
    await act(() => useApp.setState({ activeId: connection.id }))
    expect(host.querySelector('dialog')).toBeNull()
    expect(rpc.mock.calls.filter(([, , params]) => params.action === 'open')).toHaveLength(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    Object.assign(dialogs, methods)
    setGateway(null)
    useApp.setState(saved, true)
    vi.unstubAllGlobals()
  }
})
