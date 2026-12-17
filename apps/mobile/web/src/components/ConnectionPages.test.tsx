// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as client from '../client'
import { useApp } from '../store'
import { ConnectionFormPage, ConnectionsPage } from './ConnectionPages'

const link = `qingcode-next://pair?v=1&host=192.168.1.2&port=38500&fp=${'a'.repeat(64)}&code=secret123&name=Work%20PC`
const initialApp = useApp.getState()
let host: HTMLDivElement
let root: Root

const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useApp.setState({ booting: false, connections: [], form: null, page: 'connections' })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initialApp, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('首次打开以扫码为主操作，扫到后直接进入可配对的表单', async () => {
  vi.stubGlobal('QnNative', { request: vi.fn() })
  const native = vi.spyOn(client, 'callDevice').mockResolvedValue(link)
  await act(() => root.render(<ConnectionsPage />))
  expect(host.querySelectorAll('.qn-onboard-steps li')).toHaveLength(3)
  expect(host.textContent).toContain('点「二维码」，再用手机扫它')
  await act(() => button('扫码连接')!.click())
  expect(native).toHaveBeenCalledWith('pair.scan', {}, 300_000)
  expect(useApp.getState().page).toBe('form')
  expect(useApp.getState().form?.draft).toMatchObject({ host: '192.168.1.2', code: 'secret123' })

  await act(() => root.render(<ConnectionFormPage />))
  expect(host.textContent).toContain('点下面的「配对并保存」就连上了')
  expect(button('配对并保存')).toBeTruthy()
})

it('取消扫码留在引导页，二维码不对时不进入表单', async () => {
  vi.stubGlobal('QnNative', { request: vi.fn() })
  const native = vi.spyOn(client, 'callDevice').mockResolvedValueOnce(null).mockResolvedValueOnce('https://example.com')
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('扫码连接')!.click())
  await act(() => button('扫码连接')!.click())
  expect(native).toHaveBeenCalledTimes(2)
  expect(useApp.getState().page).toBe('connections')
  expect(useApp.getState().form).toBeNull()
})

it('不能扫码的环境只引导复制连接信息', async () => {
  await act(() => root.render(<ConnectionsPage />))
  expect(button('扫码连接')).toBeUndefined()
  expect(host.textContent).toContain('点「复制连接信息」，再回到这里粘贴')
  expect(button('从剪贴板导入')).toBeTruthy()
})

it('不在一起时引导走 Hub，并说明手机无需登录', async () => {
  vi.stubGlobal('QnNative', { request: vi.fn() })
  await act(() => root.render(<ConnectionsPage />))
  expect(host.textContent).toContain('启用手机直连')
  await act(() => button('不在一起')!.click())
  expect(host.querySelectorAll('.qn-onboard-steps li')).toHaveLength(3)
  expect(host.textContent).toContain('手机无需登录 Hub')
  expect(host.textContent).not.toContain('启用手机直连')
})

it('添加连接时粘贴 Hub 登录码会说明用法并清空凭据，Hub 配对信息不再要求填密码', async () => {
  const { openAddForm, setFormPaste, parsePaste } = useApp.getState()
  openAddForm()
  setFormPaste('qnhub://login?host=203.0.113.10&key=secret')
  parsePaste()
  expect(useApp.getState().form).toMatchObject({ paste: '', error: expect.stringContaining('这是 Hub 登录码') })

  setFormPaste(link.replace('192.168.1.2', `${'a'.repeat(32)}.203.0.113.10.qnhub.invalid`))
  parsePaste()
  await act(() => root.render(<ConnectionFormPage />))
  expect(host.querySelector('input[type="password"]')).toBeNull()
  expect(host.textContent).toContain('仅可使用一次')
  expect(button('配对并保存')).toBeTruthy()
})
