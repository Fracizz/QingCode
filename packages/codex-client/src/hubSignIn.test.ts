import { expect, it, vi } from 'vitest'
import { hubRoute, parseHubRoute, rememberHub, resolveHubLogin } from './hubRoute'
import { hubSignIn } from './hubSignIn'

it('never guesses a server for a bare username or sends an empty password', () => {
  expect(hubSignIn('alice', 'password', '')).toMatchObject({ code: '', needsServer: true })
  expect(hubSignIn('alice', ' ', 'preset').code).toBe('')
  expect(hubSignIn(' alice ', 'password', 'preset').code).toBe('alice@preset:password')
})

it('preserves an explicit server and legacy credentials even on configured builds', () => {
  const account = 'alice@' + 'a'.repeat(60)
  expect(hubSignIn(account, ' 自定义:密码 # ', 'preset').code).toBe(account + ': 自定义:密码 # ')
  expect(hubSignIn(account, 'password', 'preset').code).toBe(account + ':password')
  for (const code of ['alice@other:password', 'qnhub://login?x', 'qnacct1-abc']) {
    expect(hubSignIn(code, 'ignored', 'preset')).toMatchObject({ code, legacy: true })
  }
})

it('routes same-name accounts to distinct hosts or ports, with a transcription check', () => {
  expect(hubRoute('127.0.0.1', 16003)).toBe('2fwAAAT6DB')
  for (const [host, port] of [['127.0.0.1', 16003], ['127.0.0.2', 16003], ['127.0.0.1', 65535]] as const) {
    const suffix = hubRoute(host, port)
    expect(parseHubRoute(suffix)).toEqual({ host, port })
    expect(hubSignIn('xf@' + suffix, 'pw', 'preset').code).toBe('xf@' + suffix + ':pw')
  }
  expect(hubRoute('hub.example', 16003)).toBe('')
  expect(hubRoute('127.0.0.1', 0)).toBe('')
  expect(hubSignIn('xf@2fwAAAT6DC', 'pw', 'preset')).toMatchObject({ code: '', invalidRoute: true })
})

it('keeps trust by endpoint, never sending credentials in the certificate probe', async () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: store.get.bind(store), setItem: store.set.bind(store) })
  try {
    const pin = 'ab'.repeat(32)
    const code = 'xf@2fwAAAT6DB:password'
    const lookup = vi.fn().mockResolvedValue({ fingerprint: pin })
    const pinned = await resolveHubLogin(code, '', lookup)
    expect(lookup.mock.calls).toEqual([[{ host: '127.0.0.1', port: 16003 }]])
    expect(store.size).toBe(0)
    const profile = pinned.split('@')[1]!.split(':')[0]!
    expect(await resolveHubLogin(code, '', lookup, profile)).toBe(pinned)
    rememberHub({ endpoint: '127.0.0.1:16003', hubFingerprint: pin })
    expect([...store.values()]).toEqual([pin])
    expect(await resolveHubLogin(code, '', lookup)).toBe(pinned)
    expect(lookup).toHaveBeenCalledTimes(1)
    const other = 'xf@' + hubRoute('127.0.0.1', 16004) + ':password'
    expect(await resolveHubLogin(other, '', lookup, profile)).not.toBe(pinned)
    expect(lookup).toHaveBeenCalledTimes(2)
    await expect(resolveHubLogin(code, 'bad', lookup)).rejects.toThrow('SHA-256')
  } finally {
    vi.unstubAllGlobals()
  }
})
