import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@qn/protocol'
import { checkHello } from './validation'

const token = 'a'.repeat(64)
const hello = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  t: 'hello',
  protocol: PROTOCOL_VERSION,
  token,
  client: { name: 'renderer', version: '0.0.1' },
  ...overrides,
})

describe('checkHello', () => {
  it('合法首帧通过', () => {
    expect(checkHello(hello(), { token })).toEqual({
      ok: true,
      client: { name: 'renderer', version: '0.0.1' },
      protocol: PROTOCOL_VERSION,
    })
  })

  it('protocol 不符先于 token 判定，返回 protocol 错误', () => {
    expect(checkHello(hello({ protocol: 0, token: 'wrong' }), { token })).toMatchObject({
      ok: false,
      code: 'protocol',
    })
  })

  it('token 错返回 auth 错误', () => {
    expect(checkHello(hello({ token: 'b'.repeat(64) }), { token })).toMatchObject({
      ok: false,
      code: 'auth',
    })
    expect(checkHello(hello({ token: undefined }), { token })).toMatchObject({
      ok: false,
      code: 'auth',
    })
  })

  it('首帧不是 hello 或 client 不完整返回 protocol 错误', () => {
    expect(checkHello({ t: 'req', id: 1, method: 'ping' }, { token })).toMatchObject({
      ok: false,
      code: 'protocol',
    })
    expect(checkHello(null, { token })).toMatchObject({ ok: false, code: 'protocol' })
    expect(checkHello(hello({ client: { name: 'x' } }), { token })).toMatchObject({
      ok: false,
      code: 'protocol',
    })
  })

  it('透传客户端构建时间，格式不对时忽略', () => {
    expect(checkHello(hello({ client: { name: 'e', version: '1', builtAt: 5 } }), { token }))
      .toMatchObject({ ok: true, client: { name: 'e', version: '1', builtAt: 5 } })
    const check = checkHello(hello({ client: { name: 'e', version: '1', builtAt: '5' } }), { token })
    expect(check.ok && 'builtAt' in check.client).toBe(false)
  })

  it('按范围协商协议号，不要求两端相等', () => {
    expect(checkHello(hello({ protocol: 7 }), { token, protocol: 3, minClientProtocol: 2 }))
      .toMatchObject({ ok: true, protocol: 3 })
    expect(checkHello(hello({ protocol: 2 }), { token, protocol: 3, minClientProtocol: 2 }))
      .toMatchObject({ ok: true, protocol: 2 })
    expect(checkHello(hello({ protocol: 1 }), { token, protocol: 3, minClientProtocol: 2 })).toMatchObject({
      ok: false, code: 'protocol', message: '客户端协议版本 1 过旧，Server 需要至少 2，请更新客户端',
    })
  })
})
