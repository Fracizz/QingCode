// OSC 52 剪贴板写入：终端里的 CLI（如 Claude Code 选中文字后的自动复制）经 `ESC ] 52 ; Pc ; Pd` 把文本交给终端，
// 由终端写入系统剪贴板。电脑与手机终端共用解析，读剪贴板的查询 `?` 一律不应答，避免程序读取用户剪贴板。

/** 单次复制的上限（解码后字节）；超出整条丢弃。 */
export const OSC52_MAX_BYTES = 1024 * 1024

const SELECTION_RE = /^[cpqs0-7]*$/
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

/** 解析 OSC 52 的正文（`52;` 之后的部分）；返回要写入剪贴板的文本，查询、清空或非法内容返回 null。 */
export function parseOsc52(body: string): string | null {
  const separator = body.indexOf(';')
  if (separator === -1) return null
  const selection = body.slice(0, separator)
  const data = body.slice(separator + 1).replace(/\s+/g, '')
  if (!SELECTION_RE.test(selection) || !data || data === '?' || !BASE64_RE.test(data)) return null
  if (Math.floor(data.length * 3 / 4) > OSC52_MAX_BYTES) return null
  try {
    const binary = atob(data)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return text || null
  } catch {
    return null
  }
}
