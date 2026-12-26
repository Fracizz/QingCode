import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const moduleUrl = new URL('../test/simulation/network.mjs', import.meta.url)
const { parseNetworks, startNetwork } = await import(moduleUrl.href)

describe('本地模拟平台的弱网配置', () => {
  it('默认关闭，按链路独立覆盖参数', () => {
    expect(parseNetworks({})).toEqual({})
    const options = parseNetworks({ phone: 'weak,loss=0.5,up=64', desktop: 'weak', model: 'intermittent' })
    expect(options.phone).toMatchObject({ rtt: 300, loss: 0.5, up: 64, down: 1000 })
    expect(options.desktop).toMatchObject({ loss: 5, up: 512 })
    expect(options.model).toMatchObject({ online: 6000, offline: 1500 })
    expect(parseNetworks({ phone: 'switch' }).phone.name).toBe('switch')
  })

  it.each(['', 'wifi', 'normal,up=0', 'weak,rtt=-1', 'normal,loss=101', 'mobile,down=1.5',
    'normal,jitter=21', 'normal,online=500', 'weak,loss=5,loss=10', 'switch,up=100', 'normal,other=2',
    '__proto__', 'normal,constructor=2'])('拒绝不完整或越界的档位 %s', (phone) => {
    expect(() => parseNetworks({ phone })).toThrow()
  })

  it('仅手机支持切换，禁止在宿主网络设置队列', () => {
    expect(() => parseNetworks({ desktop: 'switch' })).toThrow()
    expect(() => startNetwork({ network: parseNetworks({ model: 'normal' }) }, 8000)).toThrow('namespace')
  })
})

// 显式启用的内核实测，覆盖相同 Hub 端口的方向隔离与模型上下行带宽。
it.runIf(process.platform === 'linux' && process.env.QN_SIM_NETWORK_TEST === '1')('独立命名空间按方向限速并统计真实 TCP 包', () => {
  const script = fileURLToPath(new URL('../test/simulation/check-network.mjs', import.meta.url))
  const output = execFileSync('unshare', ['-Urnpf', '--mount-proc', '--kill-child', 'sh', '-ec',
    'ip link set lo up; exec "$1" "$2" "$3"', 'network-test', process.execPath, script, readlinkSync('/proc/self/ns/net')],
  { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
  const { upMs, downMs, phoneMs } = JSON.parse(output)
  expect(phoneMs).toBeGreaterThan(100)
  expect(upMs).toBeGreaterThan(800)
  expect(downMs).toBeGreaterThan(400)
  expect(upMs).toBeGreaterThan(downMs * 1.4)
}, 20_000)
