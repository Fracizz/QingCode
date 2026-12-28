import type { TLSSocket } from 'node:tls'
import { describe, expect, it, vi } from 'vitest'
import { hubDialAddress, lanDialAddresses, openNodeSocket, type PinnedDialer } from './route'

const socket = (name: string) => ({ name, destroy: vi.fn() }) as unknown as TLSSocket

const endpoint = {
  fingerprint: 'a'.repeat(64),
  routes: [{ host: 'dev1.203.0.113.9.qnhub.invalid', port: 16003 }],
  lan: ['192.168.1.5:47391', '10.0.0.5:47391'],
}

describe('节点选路', () => {
  it('解析 Hub 地址：拨 IP，SNI 用完整主机名', () => {
    expect(hubDialAddress('dev1.203.0.113.9.qnhub.invalid', 16003))
      .toEqual({ host: '203.0.113.9', port: 16003, servername: 'dev1.203.0.113.9.qnhub.invalid' })
    expect(hubDialAddress('a.relay.example.com', 443))
      .toEqual({ host: 'a.relay.example.com', port: 443, servername: 'a.relay.example.com' })
    expect(hubDialAddress('10.0.0.2', 9)).toEqual({ host: '10.0.0.2', port: 9 })
    expect(lanDialAddresses(['192.168.1.5:47391', 'host:1', '1.2.3.4:0', 'x'])).toEqual([{ host: '192.168.1.5', port: 47391 }])
  })

  it('局域网优先，1.5 秒超时，落后的连接关掉', async () => {
    const late = socket('late')
    const dial = vi.fn<PinnedDialer>(async (host) => {
      if (host === '10.0.0.5') return socket('lan')
      await new Promise((resolve) => setTimeout(resolve, 5))
      return late
    })
    const result = await openNodeSocket(endpoint, dial, { alpn: 'qn-direct' }) as unknown as { name: string }
    expect(result.name).toBe('lan')
    expect(dial.mock.calls.map((call) => [call[0], call[3], call[5].alpn])).toEqual([
      ['192.168.1.5', 1500, ['qn-direct']], ['10.0.0.5', 1500, ['qn-direct']],
    ])
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(late.destroy).toHaveBeenCalled()
  })

  it('局域网不通时走 Hub，固定同一指纹', async () => {
    const dial = vi.fn<PinnedDialer>(async (host) => {
      if (host !== '203.0.113.9') throw new Error('unreachable')
      return socket('hub')
    })
    const result = await openNodeSocket(endpoint, dial, { alpn: 'qn-direct' }) as unknown as { name: string }
    expect(result.name).toBe('hub')
    const last = dial.mock.calls.at(-1)!
    expect(last[2]).toBe(endpoint.fingerprint)
    expect(last[5]).toEqual({ alpn: ['qn-direct'], servername: 'dev1.203.0.113.9.qnhub.invalid' })
  })

  it('全部不通时给出 Hub 路径的错误', async () => {
    const dial: PinnedDialer = async (host) => { throw new Error(`fail ${host}`) }
    await expect(openNodeSocket(endpoint, dial, { alpn: 'qn-direct' })).rejects.toThrow('fail 203.0.113.9')
  })
})
