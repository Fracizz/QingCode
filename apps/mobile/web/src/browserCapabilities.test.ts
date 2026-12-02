// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { setBrowserPushEnabled, setBrowserWakeLock, startBrowserCapabilities, type BrowserPushSettings } from './browserCapabilities'
import { useApp } from './store'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('前台常亮锁在页面隐藏时释放，回到前台后恢复，关闭后不再申请', async () => {
  let visibility: DocumentVisibilityState = 'visible'
  const request = vi.fn(async () => {
    const lock = Object.assign(new EventTarget(), {
      released: false,
      release: async () => {
        lock.released = true
        lock.dispatchEvent(new Event('release'))
      },
    })
    return lock
  })
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('navigator', { wakeLock: { request } })
  startBrowserCapabilities()
  await setBrowserWakeLock(true)
  expect(request).toHaveBeenCalledTimes(1)
  const lock = await request.mock.results[0]!.value
  visibility = 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
  expect(lock.released).toBe(true)
  visibility = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  await setBrowserWakeLock(false)
  expect((await request.mock.results[1]!.value).released).toBe(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(request).toHaveBeenCalledTimes(2)
})

it('开启时在请求网关之前从用户动作发起订阅，并只注册当前打开的对话', async () => {
  const steps: string[] = []
  const subscription = { toJSON: () => ({ endpoint: 'https://web.push.apple.com/test' }), unsubscribe: vi.fn().mockResolvedValue(true) }
  const subscribe = vi.fn(async () => { steps.push('subscribe'); return subscription })
  const fetcher = vi.fn<typeof fetch>(async () => { steps.push('request'); return Response.json({ ok: true }) })
  vi.stubGlobal('fetch', fetcher)
  const prepared = { deviceId: 'device', registration: { pushManager: { subscribe } }, publicKey: new Uint8Array(65), enabled: false, subscription: null } as unknown as BrowserPushSettings
  const previous = useApp.getState()
  useApp.setState({ page: 'chat', activeId: 'device', selectedTargetId: 'local', selectedThreadId: 'opened-thread', selectedAgent: 'pi' })
  try {
    const optedIn = await setBrowserPushEnabled(prepared, true)
    expect(steps).toEqual(['subscribe', 'request'])
    const post = fetcher.mock.calls[0]?.[1]
    expect(post?.headers).toMatchObject({ 'X-QingCode-Device': 'device' })
    expect(JSON.parse(String(post?.body))).toMatchObject({ watch: { targetId: 'local', agent: 'pi', threadId: 'opened-thread' } })
    expect(await setBrowserPushEnabled(optedIn, false)).toMatchObject({ enabled: false, subscription: null })
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe('DELETE')
  } finally {
    useApp.setState(previous, true)
  }
})
