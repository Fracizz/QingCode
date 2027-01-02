import { isAbsolutePath } from './fileLocations'
import { isHtmlPath, parseVisualizeReference } from './visualizeReference'

/** 链接标题写成 "inline" 时把页面直接显示在回复里。不支持的客户端仍显示为普通文件链接。 */
const INLINE_LINK = /^\[([^\]\r\n]*)\]\((?:<([^<>\r\n]+)>|([^\s()<>]+)) "inline"\)$/

/** 电脑版承载内联页面的协议，与应用页面不同源，也不继承应用页面的 CSP。 */
export const INLINE_HTML_SCHEME = 'qn-html'
export const MAX_INLINE_HTML_BYTES = 2 * 1024 * 1024
export const INLINE_HTML_HEIGHT = { min: 48, initial: 240, max: 6000 } as const

export type InlineHtmlReference = { path: string; title?: string }

function decodePath(path: string): string {
  try {
    return decodeURI(path)
  } catch {
    return path
  }
}

/**
 * 识别单独成段的内联页面引用。页面会自动读取，不等用户点击，
 * 因此不接受网络共享路径：Windows 访问陌生主机时会带上登录凭据的哈希。
 */
export function parseInlineHtmlReference(text: string): InlineHtmlReference | null {
  const source = text.trim()
  const reference = parseVisualizeReference(source)
  const link = reference ? null : INLINE_LINK.exec(source)
  const path = reference?.path ?? link?.[2] ?? decodePath(link?.[3] ?? '')
  if (!isAbsolutePath(path) || !isHtmlPath(path) || /^[\\/]{2}/.test(path) || /[\u0000-\u001f]/.test(path)) return null
  const title = reference?.title ?? link?.[1]?.trim().slice(0, 160)
  return title ? { path, title } : { path }
}

export function inlineHtmlReferenceInParagraph(text: string, position?: {
  start: { offset?: number }; end: { offset?: number }
}): InlineHtmlReference | null {
  const start = position?.start.offset
  const end = position?.end.offset
  return start !== undefined && end !== undefined ? parseInlineHtmlReference(text.slice(start, end)) : null
}

const CHASE_MS = 200
const CHASE_LIMIT = 10

/**
 * 把页面上报的内容高度换成框架高度。使用 vh 的页面会随框架一起变高，
 * 短时间内反复增加同样的高度时退回起始高度并停止跟随，其余内容在框架内滚动。
 */
export function inlineHtmlHeightFollower(): (reported: number, now: number) => number {
  let height = 0
  let start = 0
  let step = 0
  let repeats = 0
  let changedAt = -Infinity
  return (reported, now) => {
    const next = Math.min(INLINE_HTML_HEIGHT.max, Math.max(INLINE_HTML_HEIGHT.min, Math.ceil(reported)))
    const delta = next - height
    if (delta === 0) return height
    repeats = delta > 0 && delta === step && now - changedAt < CHASE_MS ? repeats + 1 : 0
    if (repeats === 0) start = height || next
    step = delta
    changedAt = now
    if (repeats < CHASE_LIMIT) height = next
    else if (repeats === CHASE_LIMIT) height = start
    return height
  }
}
