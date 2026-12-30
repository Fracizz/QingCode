// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as browserQr from '../browserQr'
import * as client from '../client'
import { useApp } from '../store'
import { useToasts } from '../toast'
import { BrowserLoginForm } from './BrowserLoginForm'
import { ConnectionFormPage, ConnectionsPage } from './ConnectionPages'

const link = `qingcode-next://pair?v=1&host=192.168.1.2&port=38500&fp=${'a'.repeat(64)}&code=secret123&name=Work%20PC`
const initialApp = useApp.getState()
let host: HTMLDivElement
let root: Root

const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)

/** 相机画面用假流代替，识别结果由 frames 逐帧给出。 */
function stubCamera(...frames: Array<string | null>) {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() })
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track], getVideoTracks: () => [track] })
  vi.stubGlobal('QnNative', { request: vi.fn() })
  vi.stubGlobal('navigator', Object.create(navigator, { mediaDevices: { value: { getUserMedia } } }))
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(browserQr, 'createFrameScanner').mockReturnValue(() => frames.shift() ?? null)
  return { track, getUserMedia }
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }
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

it('首次打开以扫码为主操作，扫到后直接配对', async () => {
  const { track, getUserMedia } = stubCamera(link)
  const pairAndSave = vi.fn().mockResolvedValue(undefined)
  useApp.setState({ pairAndSave })
  const native = vi.spyOn(client, 'callDevice').mockResolvedValue({ granted: true })
  await act(() => root.render(<ConnectionsPage />))
  expect(host.querySelectorAll('.qn-onboard-steps li')).toHaveLength(3)
  expect(host.textContent).toContain('点「二维码」，再用手机扫它')
  await act(() => button('扫码连接')!.click())
  expect(native).toHaveBeenCalledWith('camera.request', {}, 300_000)
  expect(getUserMedia).toHaveBeenCalledOnce()
  expect(track.stop).toHaveBeenCalled()
  expect(useApp.getState().page).toBe('form')
  expect(useApp.getState().form?.draft).toMatchObject({ host: '192.168.1.2', code: 'secret123' })
  expect(pairAndSave).toHaveBeenCalledOnce()

  await act(() => root.render(<ConnectionFormPage />))
  expect(host.textContent).toContain('点下面的「配对并保存」就连上了')
  expect(button('配对并保存')).toBeTruthy()
})

it('导入失败或缺配对密码时不自动配对，重新配对遇到新证书须由用户确认', async () => {
  const pairAndSave = vi.fn().mockResolvedValue(undefined)
  const text = vi.fn<() => Promise<string>>()
  useApp.setState({ pairAndSave })
  vi.spyOn(client, 'getGateway').mockReturnValue({ readClipboard: text } as unknown as client.Gateway)
  useApp.getState().openAddForm()
  await act(() => root.render(<ConnectionFormPage />))
  for (const value of ['无关内容', link.replace('code=secret123', 'code=abc')]) {
    text.mockResolvedValueOnce(value)
    await act(() => button('从剪贴板导入')!.click())
  }
  expect(pairAndSave).not.toHaveBeenCalled()

  const saved = { id: 'pc', name: 'PC', desktopName: 'PC', host: '192.168.1.2', port: 38500, createdAt: 1 }
  await act(() => useApp.setState({ connections: [{ ...saved, fp: 'b'.repeat(64) }], needsRepair: { pc: 'fingerprint' } }))
  await act(() => useApp.getState().beginRepair('pc'))
  text.mockResolvedValueOnce(link)
  await act(() => button('从剪贴板导入')!.click())
  expect(useApp.getState().form?.draft.code).toBe('secret123')
  expect(pairAndSave).not.toHaveBeenCalled()

  await act(() => useApp.setState({ connections: [{ ...saved, fp: 'a'.repeat(64) }] }))
  await act(() => useApp.getState().connectImported())
  expect(pairAndSave).toHaveBeenCalledOnce()
})

it('扫到其他二维码时提示并继续扫，关闭后释放相机并留在引导页', async () => {
  const { track } = stubCamera('https://example.com')
  vi.spyOn(client, 'callDevice').mockResolvedValue({ granted: true })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('扫码连接')!.click())
  expect(host.querySelector('dialog')?.textContent).toContain('二维码里没有可用的 QingCode 配对链接')
  expect(track.stop).not.toHaveBeenCalled()
  await act(() => host.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click())
  expect(track.stop).toHaveBeenCalled()
  expect(host.querySelector('dialog')).toBeNull()
  expect(button('扫码连接')!.disabled).toBe(false)
  expect(useApp.getState().page).toBe('connections')
  expect(useApp.getState().form).toBeNull()
})

it('没有相机权限时说明原因，不打开扫码页', async () => {
  const { getUserMedia } = stubCamera()
  vi.spyOn(client, 'callDevice').mockRejectedValue({ code: 'camera_denied', message: '没有相机权限' })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('扫码连接')!.click())
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(host.querySelector('dialog')).toBeNull()
  expect(useToasts.getState().items.at(-1)?.message).toBe('没有相机权限')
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

it('submits Hub passwords without trimming or applying direct pairing rules', async () => {
  const pair = vi.fn().mockRejectedValue(new Error('test rejection'))
  vi.spyOn(client, 'getGateway').mockReturnValue({ browser: { pair } } as unknown as client.Gateway)
  vi.stubGlobal('location', { hostname: 'w-' + 'a'.repeat(32) + '.relay.example.test', protocol: 'http:' })
  await act(() => root.render(<BrowserLoginForm needsRepair={false} loadError={null} />))
  expect(host.textContent).toContain('网页版密码或一次性配对码')
  expect(host.textContent).toContain('明文传输')
  const input = host.querySelector<HTMLInputElement>('input[type=password]')!
  expect(input.hasAttribute('maxlength')).toBe(false)
  const submit = async (value: string) => {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => button('登录')!.click())
  }
  await submit('1234🙂')
  expect(pair).not.toHaveBeenCalled()
  for (const password of ['123456', ' 中文🙂 !' + 'a'.repeat(30) + ' ']) {
    await submit(password)
    expect(pair).toHaveBeenLastCalledWith(password, undefined)
  }
})

it('opens one-time pairing import only on a Hub browser host', async () => {
  vi.stubGlobal('location', { hostname: 'w-' + 'a'.repeat(32) + '.relay.example.test' })
  await act(() => root.render(<BrowserLoginForm needsRepair={false} loadError={null} />))
  expect(host.querySelector('details')?.open).toBe(true)
  expect(host.textContent).toContain('配对浏览器')
  expect(host.textContent).not.toContain('配对密码')
  vi.stubGlobal('location', { hostname: '192.168.1.1' })
  await act(() => root.render(<BrowserLoginForm key="lan" needsRepair={false} loadError={null} />))
  expect(host.querySelector('details')?.open).toBe(false)
  expect(host.textContent).toContain('配对密码')
  const meta = document.createElement('meta')
  meta.name = 'qingcode-hub'
  document.head.append(meta)
  try {
    await act(() => root.render(<BrowserLoginForm key="hub-ip" needsRepair={false} loadError={null} />))
    expect(host.querySelector('details')?.open).toBe(true)
    expect(host.textContent).toContain('配对浏览器')
  } finally {
    meta.remove()
  }
})
