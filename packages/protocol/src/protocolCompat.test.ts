import { describe, expect, it } from 'vitest'
import { acceptServerProtocol, negotiateClientProtocol } from './protocolCompat'

describe('negotiateClientProtocol', () => {
  it('取两端都支持的最高协议号', () => {
    expect(negotiateClientProtocol(1, 3, 1)).toEqual({ ok: true, protocol: 1 })
    expect(negotiateClientProtocol(5, 3, 1)).toEqual({ ok: true, protocol: 3 })
    expect(negotiateClientProtocol(2, 3, 2)).toEqual({ ok: true, protocol: 2 })
  })

  it('低于下限或无效时拒绝', () => {
    expect(negotiateClientProtocol(1, 3, 2)).toMatchObject({ ok: false, issue: 'client_too_old' })
    expect(negotiateClientProtocol(0)).toMatchObject({ ok: false, issue: 'invalid' })
    expect(negotiateClientProtocol('1')).toMatchObject({ ok: false, issue: 'invalid' })
    expect(negotiateClientProtocol(1.5)).toMatchObject({ ok: false, issue: 'invalid' })
  })
})

describe('acceptServerProtocol', () => {
  it('接受下限到本端之间的协议号', () => {
    expect(acceptServerProtocol(2, 3, 1)).toEqual({ ok: true, protocol: 2 })
    expect(acceptServerProtocol(3, 3, 3)).toEqual({ ok: true, protocol: 3 })
  })

  it('过旧、过新或无效时拒绝', () => {
    expect(acceptServerProtocol(1, 3, 2)).toMatchObject({ ok: false, issue: 'server_too_old' })
    expect(acceptServerProtocol(4, 3, 1)).toMatchObject({ ok: false, issue: 'server_too_new' })
    expect(acceptServerProtocol(undefined)).toMatchObject({ ok: false, issue: 'invalid' })
  })
})
