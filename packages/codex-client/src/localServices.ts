export { previewAddress } from '../../protocol/src/preview'
// 对话和终端里发现的本机服务地址：识别、合并与排序的纯逻辑，供聊天顶栏和终端标题栏的预览入口共用。
import type { ItemView } from './conversationState'

export type LocalService = {
  /** 可直接在浏览器打开的地址，0.0.0.0 已换成 localhost */
  url: string
  /** 入口上显示的简短地址 */
  label: string
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// 只认带端口的回环与通配地址，与目标机终端的识别范围一致。
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{1,5}(?!\d)(?:[/?#][^\s"'<>`\\，。；！？、（）【】]*)?/gi
// 开发服务器启动时的说法。命令已结束时靠它区分启动日志和恰好提到地址的普通输出。
const ANNOUNCED = /\b(?:local|network|listening|running|serving|starting|started|ready|available)\b/i
// 搜索和差异的输出是文件内容，里面的地址多为示例。
const QUOTES_FILES = /(?:^|[\s;&|("'])(?:rg|grep|egrep|findstr|select-string|git\s+(?:\S+\s+){0,3}?(?:diff|show|log|grep|blame))(?=\s|$)/i
const BACKGROUND_OUTPUT_TOOLS = new Set(['BashOutput', 'TaskOutput'])
const API_PATH = /^\/(?:api|graphql|rpc|ws|metrics|health|healthz|v\d+)(?:[/.]|$)|\.(?:json|m?js|css|map|tsx?|png|svg|ico)$/i
/** 地址通常在启动时打印。长输出只看首尾，流式更新时不必反复扫描全部日志。 */
const SCAN_EDGE = 16_000

function extract(output: string, announcedOnly: boolean): string[] {
  const text = output.length > SCAN_EDGE * 2 ? `${output.slice(0, SCAN_EDGE)}\n${output.slice(-SCAN_EDGE)}` : output
  if (!text.includes('://')) return []
  return text.replace(ANSI, '').split(/[\r\n]+/).flatMap((line) => {
    const urls = line.match(LOCAL_URL)
    if (!urls || (announcedOnly && !ANNOUNCED.test(line.replace(LOCAL_URL, '')))) return []
    return urls.map((url) => {
      const trimmed = url.replace(/[.,;:!?*}\]>]+$/, '')
      return trimmed.includes('(') ? trimmed : trimmed.replace(/\)+[.,;:!?]*$/, '')
    })
  })
}

function itemUrls(item: ItemView): string[] {
  if (item.kind === 'other') {
    return item.toolDetails && item.status !== 'failed' && BACKGROUND_OUTPUT_TOOLS.has(item.toolDetails.name)
      ? extract(item.toolDetails.result, true) : []
  }
  if (item.kind !== 'command' || QUOTES_FILES.test(item.command)) return []
  // 仍在运行的命令就是服务本身；失败或中断的命令，服务也随之结束。
  if (item.status === 'inProgress') return extract(item.output, false)
  return item.status === 'completed' && !item.exitCode ? extract(item.output, true) : []
}

// 条目更新时会换成新对象，按对象缓存后，流式回复期间只重扫变化的那条。
const cache = new WeakMap<ItemView, string[]>()

/** 对话命令输出里的本机服务地址，旧的在前。正文提到的地址不算，避免把举例当成服务。 */
export function conversationServiceUrls(items: readonly ItemView[]): string[] {
  return items.flatMap((item) => {
    let urls = cache.get(item)
    if (!urls) cache.set(item, urls = itemUrls(item))
    return urls
  })
}

/** 每个端口保留一个地址：根路径优先，其次页面，最后才是接口和静态文件；同级取较新的。只有接口的端口排在后面。 */
export function localServices(urls: readonly string[]): LocalService[] {
  const services = new Map<string, LocalService & { rank: number; order: number }>()
  urls.forEach((raw, order) => {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      return
    }
    if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') parsed.hostname = 'localhost'
    const { pathname } = parsed
    const rank = pathname === '/' ? 0 : API_PATH.test(pathname) ? 2 : 1
    const port = parsed.port || parsed.protocol
    const known = services.get(port)
    if (known && known.rank < rank) {
      known.order = order
      return
    }
    services.set(port, { url: parsed.href, label: `${parsed.host}${pathname === '/' ? '' : pathname}`, rank, order })
  })
  return [...services.values()]
    .sort((a, b) => Number(a.rank === 2) - Number(b.rank === 2) || b.order - a.order)
    .map(({ url, label }) => ({ url, label }))
}
