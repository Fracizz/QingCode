// 公网地址的选路。电脑开着 TUN 类代理时，默认路由会把 Hub 流量绕到代理节点，握手常要几秒，
// 而直接从物理网卡出去只要几十到一百多毫秒。先走默认路由，稍慢就让各网卡同时拨号，谁先完成用谁。
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

/** 没有代理时默认路由通常在此之前完成，不会多拨连接。 */
const HEAD_START_MS = 150
/** 沿用上次最快的线路时，超过这个时间才再试其他线路。 */
const REMEMBERED_HEAD_START_MS = 1_000
/** 线路快慢会变，隔一段时间重新比较。 */
const REMEMBER_MS = 10 * 60_000
const MAX_INTERFACES = 4

const localNetworks = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) localNetworks.addSubnet(address, prefix)

/** 只有 Windows 会按绑定的源地址选出口网卡，其他系统绑定后仍走默认路由。 */
export function routeAddresses(host: string, platform = process.platform, interfaces = networkInterfaces()): string[] {
  const kind = isIP(host)
  if (platform !== 'win32' || kind === 6 || host === 'localhost' || (kind === 4 && localNetworks.check(host))) return []
  return Object.values(interfaces).flatMap((items) => items ?? [])
    .filter((item) => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))
    .map((item) => item.address)
    .slice(0, MAX_INTERFACES)
}

type Route = string | undefined
const remembered = new Map<string, { route: Route; until: number }>()

/** open 的参数是要绑定的本机地址，undefined 表示默认路由。落选的连接由 signal 取消。 */
export async function openFastest<T>(
  key: string,
  addresses: readonly string[],
  open: (route: Route, signal: AbortSignal) => Promise<T>,
  discard: (connection: T) => void,
): Promise<T> {
  const known = remembered.get(key)
  // 换网后记住的地址可能已不存在。
  const saved = known && known.until > Date.now() && (known.route === undefined || addresses.includes(known.route)) ? known : undefined
  const first = saved?.route
  const routes: Route[] = [first, ...[undefined, ...addresses].filter((route) => route !== first)]
  const controllers = routes.map(() => new AbortController())
  return new Promise<T>((resolve, reject) => {
    let done = false
    let failed = 0
    let defaultError: unknown
    let othersStarted = false
    const start = (index: number): void => {
      const route = routes[index]
      open(route, controllers[index]!.signal).then((connection) => {
        if (done) return discard(connection)
        done = true
        clearTimeout(timer)
        controllers.forEach((controller, other) => { if (other !== index) controller.abort() })
        if (!saved || saved.route !== route) remembered.set(key, { route, until: Date.now() + REMEMBER_MS })
        resolve(connection)
      }, (error: unknown) => {
        if (route === undefined) defaultError = error
        failed++
        if (done) return
        if (failed === routes.length) {
          done = true
          remembered.delete(key)
          // 绑定网卡的失败原因对用户没有意义，只报默认路由的。
          reject(defaultError)
        } else startOthers()
      })
    }
    const startOthers = (): void => {
      if (othersStarted) return
      othersStarted = true
      clearTimeout(timer)
      for (let index = 1; index < routes.length; index++) start(index)
    }
    const timer = setTimeout(startOthers, saved ? REMEMBERED_HEAD_START_MS : HEAD_START_MS)
    start(0)
  })
}
