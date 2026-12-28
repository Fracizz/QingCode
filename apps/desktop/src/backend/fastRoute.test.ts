import type { NetworkInterfaceInfo } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { openFastest, routeAddresses } from './fastRoute'

const nic = (address: string, internal = false) => ({ family: 'IPv4', address, internal }) as NetworkInterfaceInfo
const interfaces = { lo: [nic('127.0.0.1', true)], tun: [nic('172.18.0.1')], lan: [nic('192.168.1.5')], none: [nic('169.254.3.4')] }

/** 每条线路按给定毫秒数完成；负数表示失败。 */
function dialer(times: Record<string, number>) {
  const cancelled: string[] = []
  const open = vi.fn((route: string | undefined, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    const name = route ?? 'default'
    const ms = times[name]!
    const timer = setTimeout(() => ms < 0 ? reject(new Error(`fail ${name}`)) : resolve(name), Math.abs(ms))
    signal.addEventListener('abort', () => { clearTimeout(timer); cancelled.push(name); reject(new Error('lost')) })
  }))
  return { open, cancelled, routes: () => open.mock.calls.map(([route]) => route ?? 'default') }
}

describe('公网选路', () => {
  it('只在 Windows 上为公网地址列出网卡', () => {
    expect(routeAddresses('203.0.113.9', 'win32', interfaces)).toEqual(['172.18.0.1', '192.168.1.5'])
    expect(routeAddresses('hub.example.com', 'win32', interfaces)).toEqual(['172.18.0.1', '192.168.1.5'])
    for (const host of ['127.0.0.1', '192.168.1.9', '172.18.0.2', '100.100.1.1', 'localhost', '::1']) {
      expect(routeAddresses(host, 'win32', interfaces)).toEqual([])
    }
    expect(routeAddresses('203.0.113.9', 'linux', interfaces)).toEqual([])
  })

  it('默认路由够快时不多拨连接', async () => {
    const dial = dialer({ default: 5, lan: 5 })
    await expect(openFastest('fast', ['lan'], dial.open, vi.fn())).resolves.toBe('default')
    expect(dial.routes()).toEqual(['default'])
  })

  it('默认路由慢时改用先完成的网卡，取消其余连接，并在下次直接沿用', async () => {
    const dial = dialer({ default: 5_000, lan: 5 })
    await expect(openFastest('slow', ['lan'], dial.open, vi.fn())).resolves.toBe('lan')
    expect(dial.cancelled).toEqual(['default'])
    await expect(openFastest('slow', ['lan'], dial.open, vi.fn())).resolves.toBe('lan')
    expect(dial.routes()).toEqual(['default', 'lan', 'lan'])
    // 换网后原网卡地址消失，回到默认路由。
    const moved = dialer({ default: 5, other: 5 })
    await expect(openFastest('slow', ['other'], moved.open, vi.fn())).resolves.toBe('default')
  })

  it('沿用的线路失败时立即试其他线路，全部失败时报默认路由的原因', async () => {
    await openFastest('broken', ['lan'], dialer({ default: 5_000, lan: 5 }).open, vi.fn())
    await expect(openFastest('broken', ['lan'], dialer({ default: 5, lan: -1 }).open, vi.fn())).resolves.toBe('default')
    await expect(openFastest('down', ['lan'], dialer({ default: -1, lan: -5 }).open, vi.fn())).rejects.toThrow('fail default')
  })
})
