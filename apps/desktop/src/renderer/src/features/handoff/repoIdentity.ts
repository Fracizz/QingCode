import type { GitRemoteAddress } from '@qn/protocol'

/**
 * 仓库地址归一成「主机/路径」，HTTPS、SSH 与 scp 写法得到同一结果。
 * 本机路径和 file:// 在别的主机上没有意义，返回 null。
 */
export function repoIdentity(url: string): string | null {
  const value = url.trim()
  let host: string
  let path: string
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      return null
    }
    if (!/^(?:https?|ssh|git|git\+ssh):$/i.test(parsed.protocol)) return null
    // 同一台自建服务的 HTTP 与 SSH 端口不同，不参与比较。
    host = parsed.hostname
    path = parsed.pathname
  } else {
    // 单个字母加冒号是 Windows 盘符，不是主机名。
    const scp = /^(?:[^@/\\\s]+@)?([^:/\\\s]{2,}|\[[^\]]+\]):(?!\/\/)(.+)$/.exec(value)
    if (!scp) return null
    host = scp[1]!
    path = scp[2]!
  }
  try {
    path = decodeURIComponent(path)
  } catch {
    // 地址里有不成对的百分号时按原文比较。
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return host && path ? `${host}/${path}`.toLowerCase() : null
}

export function repoIdentities(remotes: readonly GitRemoteAddress[]): string[] {
  return [...new Set(remotes.map(({ url }) => repoIdentity(url)).filter((value) => value !== null))]
}
