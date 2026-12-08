// 终端输出里的本地服务地址检测：开发服务器打印 http://localhost:5173/ 时，前端提示在内置浏览器预览。
// 只认回环与通配地址（localhost、127.0.0.1、0.0.0.0、[::1]），必须带端口；远程地址不是"本机服务"，一律不提示。
// 纯逻辑：按行缓冲处理分块截断，先去掉 ANSI 序列再匹配；单行缓冲有上限，防止无换行的大输出撑内存。

/** 未完结行最多保留的字符数；超出时只保留末尾（URL 从行首被截断后不再是合法 URL）。 */
export const URL_LINE_MAX = 2048
/** 每个终端最近发现的地址保留条数（term.info.urls）。 */
export const URL_RECENT_MAX = 5
/** 去重集合的上限，超过后淘汰最旧的，防止长期运行的终端无限增长。 */
export const URL_SEEN_MAX = 256

export type LocalUrl = {
  /** 规范化后的完整地址：小写 scheme/host，路径至少为 "/"，host 保持原样（0.0.0.0 不替换） */
  url: string
  /** URL 形式的 host（IPv6 带方括号） */
  host: string
  port: number
  /** 去重键：host:port/path，不含 scheme */
  key: string
}

// CSI（含 SGR 颜色）、OSC（BEL 或 ST 结尾，或到行尾未结尾）、字符集选择、其余两字节 ESC 序列
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[()*+][0-9A-Za-z]|\x1b[@-Z\\-_]/g
// 其余控制字符（退格、BEL 等）当成分隔，避免把不相干的文字粘进地址
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const LOCAL_URL_RE =
  // eslint-disable-next-line no-control-regex
  /\b(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?!\d)(\/[^\x00-\x20"'<>`\x7f-￿]*)?/gi
const TRAILING_PUNCTUATION = '.,;:!?)]}>*'

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '').replace(CONTROL_RE, ' ')
}

/** 去掉结尾标点；右括号只在没有对应左括号时才去掉，保留 /a_(b) 这类路径。 */
function trimPath(path: string): string {
  let end = path.length
  while (end > 0) {
    const ch = path[end - 1]!
    if (!TRAILING_PUNCTUATION.includes(ch)) break
    if (ch === ')') {
      const body = path.slice(0, end)
      const opens = body.split('(').length - 1
      const closes = body.split(')').length - 1
      if (closes <= opens) break
    }
    end--
  }
  return path.slice(0, end)
}

/** 从已去掉 ANSI 的文本里提取本地地址（按出现顺序，可能有重复）。 */
export function extractLocalUrls(text: string): LocalUrl[] {
  const found: LocalUrl[] = []
  for (const match of text.matchAll(LOCAL_URL_RE)) {
    const port = Number(match[3])
    if (port < 1 || port > 65535) continue
    const scheme = match[1]!.toLowerCase()
    const host = match[2]!.toLowerCase()
    const path = trimPath(match[4] ?? '') || '/'
    found.push({ url: `${scheme}://${host}:${port}${path}`, host, port, key: `${host}:${port}${path}` })
  }
  return found
}

/** 一个终端的地址检测：按行缓冲输出，返回"之前没见过"的新地址，并记住最近的几个。 */
export class LocalUrlTracker {
  private pending = ''
  private readonly seen = new Set<string>()
  private readonly urls: string[] = []

  /** 喂入一块输出文本，返回其中新出现的地址。 */
  feed(text: string): LocalUrl[] {
    const lines = (this.pending + text).split(/\r\n|\n|\r/)
    // 最后一段是未完结的行，等换行到来再判断，避免把被截断的端口当成完整地址
    const rest = lines.pop() ?? ''
    this.pending = rest.length > URL_LINE_MAX ? rest.slice(rest.length - URL_LINE_MAX) : rest
    const fresh: LocalUrl[] = []
    for (const line of lines) {
      if (!line.includes('/')) continue
      for (const found of extractLocalUrls(stripAnsi(line))) {
        if (this.seen.has(found.key)) continue
        this.seen.add(found.key)
        if (this.seen.size > URL_SEEN_MAX) this.seen.delete(this.seen.values().next().value as string)
        this.urls.push(found.url)
        if (this.urls.length > URL_RECENT_MAX) this.urls.shift()
        fresh.push(found)
      }
    }
    return fresh
  }

  /** 最近发现的地址，旧的在前，最多 URL_RECENT_MAX 个。 */
  recent(): string[] {
    return [...this.urls]
  }
}
