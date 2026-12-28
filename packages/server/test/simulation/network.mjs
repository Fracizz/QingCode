import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

// rtt、jitter 和在线/离线窗口用毫秒，loss 为单向百分比，up/down 用 kbit/s。
const profiles = {
  normal:       { rtt: 20,  jitter: 0,   loss: 0,  up: 100000, down: 100000 },
  mobile:       { rtt: 100, jitter: 10,  loss: 1,  up: 5000,   down: 10000 },
  weak:         { rtt: 300, jitter: 45,  loss: 5,  up: 512,    down: 1000 },
  extreme:      { rtt: 800, jitter: 120, loss: 15, up: 128,    down: 256 },
  intermittent: { rtt: 200, jitter: 20,  loss: 0,  up: 1000,   down: 2000, online: 6000, offline: 1500 },
}
const bounds = { rtt: [0, 10000], jitter: [0, 5000], loss: [0, 100], up: [1, 1000000], down: [1, 1000000],
  online: [100, 3600000], offline: [100, 3600000] }

export function parseNetworks(values) {
  const result = {}
  for (const link of ['phone', 'desktop', 'model']) {
    if (values[link] === undefined) continue
    const [name, ...params] = values[link].split(',')
    if (name === 'switch' && link === 'phone' && !params.length) {
      result.phone = { name, ...profiles.normal }
      continue
    }
    if (!Object.hasOwn(profiles, name)) throw new Error('未知网络档位 ' + link)
    const profile = { name, ...profiles[name] }
    const used = new Set()
    for (const param of params) {
      const [, key, raw] = /^([a-z]+)=(\d+(?:\.\d+)?)$/.exec(param) ?? []
      if (!Object.hasOwn(bounds, key) || used.has(key)) throw new Error('无效或重复的网络参数 ' + link)
      const value = Number(raw)
      const [min, max] = bounds[key]
      if ((key !== 'loss' && !Number.isInteger(value)) || value < min || value > max) {
        throw new Error(link + '.' + key + ' 范围 ' + min + '–' + max)
      }
      used.add(key)
      profile[key] = value
    }
    if (profile.jitter > profile.rtt || !!profile.online !== !!profile.offline) {
      throw new Error('抖动不能超过往返时间，在线与离线时长必须成对指定')
    }
    result[link] = profile
  }
  return result
}

function tc(...args) {
  return execFileSync('tc', args.map(String), { encoding: 'utf8', timeout: 3000 })
}

function counters() {
  return JSON.parse(tc('-s', '-j', 'qdisc', 'show', 'dev', 'lo'))
}

// 单端口 Hub 用来源地址区分手机与电脑。反向包匹配客户端目的地址和服务端源端口。
// 模型只按独立端口匹配，节点内部 IPC、网关回环监听和其他 Agent 流量不进模拟队列。
function shapeLink(link, port, index, initial) {
  const queues = ['up', 'down'].map((direction, i) => {
    const band = index * 2 + 2 + i
    const handle = band + '0:'
    const args = ['dev', 'lo', 'parent', '1:' + band, 'handle', handle, 'netem']
    const address = link === 'phone' ? '127.0.0.2/31' : '127.0.0.1/32'
    const match = i ? ['src_port', port, 'dst_ip', address] : ['dst_port', port, 'src_ip', address]
    function set(profile, offline, command = 'change') {
      tc('qdisc', command, ...args, 'delay', profile.rtt * 500 + 'us', profile.jitter * 500 + 'us',
        'loss', (offline ? 100 : profile.loss) + '%', 'rate', profile[direction] + 'kbit')
    }
    set(initial, false, 'add')
    tc('filter', 'add', 'dev', 'lo', 'parent', '1:', 'protocol', 'ip', 'prio', band,
      'flower', 'ip_proto', 'tcp', ...match, 'classid', '1:' + band)
    return { direction, set, handle }
  })
  return {
    set(profile, offline) { for (const q of queues) q.set(profile, offline) },
    stats(all) {
      const result = {}
      for (const { direction, handle } of queues) {
        const q = all.find((item) => item.kind === 'netem' && item.handle === handle)
        if (!q || !Number.isFinite(q.packets) || !Number.isFinite(q.drops)) throw new Error('missing netem counters')
        result[direction] = { bytes: q.bytes, packets: q.packets, drops: q.drops }
      }
      return result
    },
  }
}

export function startNetwork(options, modelPort) {
  const entries = Object.entries(options.network)
  if (!entries.length) return
  if (process.pid !== 1 || !options.hostNet || readlinkSync('/proc/self/ns/net') === options.hostNet ||
      Object.values(networkInterfaces()).flat().some((i) => !i.internal)) {
    throw new Error('network namespace required')
  }
  // 只修改本次 unshare 创建的 lo，避免 TCP 合并成 64 KiB 大包影响丢包与限速结果。
  execFileSync('ip', ['link', 'set', 'lo', 'mtu', '1500'])
  execFileSync('ethtool', ['-K', 'lo', 'tso', 'off', 'gso', 'off', 'gro', 'off'])
  tc('qdisc', 'add', 'dev', 'lo', 'root', 'handle', '1:', 'prio', 'bands', 7, 'priomap', ...Array(16).fill(0))
  const start = performance.now()
  const events = []
  function record(link, action) {
    const ms = Math.round(performance.now() - start)
    if (options.mode === 'serve') console.log('network', ms, link, action)
    else events.push({ ms, link, action })
  }
  const links = new Map()
  const outages = []
  for (const [i, [link, profile]] of entries.entries()) {
    const pair = shapeLink(link, link === 'model' ? modelPort : options.port, i, profile)
    links.set(link, pair)
    record(link, profile.name === 'switch' ? 'wifi' : profile.name)
    if (!profile.offline) continue
    let timer
    function change(offline) {
      clearTimeout(timer)
      pair.set(profile, offline)
      record(link, offline ? 'offline' : 'online')
      timer = setTimeout(() => change(!offline), offline ? profile.offline : profile.online)
    }
    outages.push(() => change(true))
    if (options.mode === 'serve') timer = setTimeout(() => change(true), profile.online)
  }

  let cellular = false
  return {
    get phoneAddress() { return cellular ? '127.0.0.3' : '127.0.0.2' },
    handoff() {
      if (options.network.phone?.name !== 'switch') return
      cellular = !cellular
      links.get('phone').set(cellular ? profiles.mobile : profiles.normal, false)
      record('phone', cellular ? 'mobile' : 'wifi')
    },
    // 直接在首个回复前启动周期，避免短测试在第一次离线前就结束。
    get pendingOutage() { return outages.length > 0 },
    beforeReply() { for (const begin of outages.splice(0)) begin() },
    snapshot() {
      const all = counters()
      const traffic = Object.fromEntries([...links].map(([name, pair]) => [name, pair.stats(all)]))
      return { config: options.network, events, traffic }
    },
  }
}
