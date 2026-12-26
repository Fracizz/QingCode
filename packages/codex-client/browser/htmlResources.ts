import { dirname, imageDataUrl, isAbsolutePath, joinPath, projectPathKey } from '../src/fileLocations'

export type ReadHtmlResource = (path: string, kind: 'image' | 'style') => Promise<string | null>

const MAX_REFERENCES = 64
// srcdoc 为每处引用保存一份数据，即使同一张图片只读过一次。
const MAX_EMBEDDED_CHARS = 24 * 1024 * 1024

function relativeResource(root: string, base: string, url: string, kind: 'image' | 'style'): string | null {
  if (!root || !url || url.length > 4096) return null
  let name: string
  try {
    name = decodeURIComponent(url.split(/[?#]/, 1)[0]!).trim()
  } catch {
    return null
  }
  if (isAbsolutePath(name) || /[:\u0000-\u001f]/.test(name)) return null
  if (!(kind === 'style' ? /\.css$/i : /\.(?:png|jpe?g|gif|webp|svg)$/i).test(name)) return null
  const path = joinPath(base, name)
  return projectPathKey(path).startsWith(projectPathKey(root).replace(/\/$/, '') + '/') ? path : null
}

// 跳过注释和普通字符串，只处理常见的 url(...)，其余 CSS 仍由 iframe 的 CSP 约束。
const CSS_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^\s()'"]+))\s*\)/gi

/** 仅在惰性文档里替换资源，之后仍须经过静态预览的标签和属性白名单。 */
export async function inlineHtmlResources(
  parsed: Document, htmlPath: string, read: ReadHtmlResource, signal: AbortSignal,
): Promise<boolean> {
  const root = dirname(htmlPath)
  const jobs: Array<() => Promise<void>> = []
  const cache = new Map<string, Promise<string | null>>()
  const finish: Array<() => void> = []
  let remaining = MAX_EMBEDDED_CHARS
  let incomplete = false

  function enqueue(path: string, kind: 'image' | 'style', apply: (content: string) => void) {
    if (jobs.length >= MAX_REFERENCES) {
      incomplete = true
      return
    }
    jobs.push(async () => {
      if (remaining <= 0) {
        incomplete = true
        return
      }
      const key = projectPathKey(path)
      let pending = cache.get(key)
      if (!pending) {
        pending = read(path, kind).catch(() => null)
        cache.set(key, pending)
      }
      const content = await pending
      if (signal.aborted) return
      if (content === null) {
        incomplete = true
        return
      }
      remaining -= content.length
      if (remaining < 0) {
        incomplete = true
        return
      }
      apply(content)
    })
  }

  function css(text: string, base: string, write: (value: string) => void) {
    if (!/url\(/i.test(text)) return
    const replacements = new Map<number, string>()
    for (const match of text.matchAll(CSS_TOKEN)) {
      const url = match[1] ?? match[2] ?? match[3]
      if (!url) continue
      if (jobs.length >= MAX_REFERENCES) {
        incomplete = true
        break
      }
      const path = relativeResource(root, base, url, 'image')
      if (path) enqueue(path, 'image', (data) => replacements.set(match.index, 'url("' + imageDataUrl(data, path) + '")'))
    }
    finish.push(() => {
      if (!replacements.size) return
      write(text.replace(CSS_TOKEN, (token, _a, _b, _c, index) => replacements.get(index) ?? token))
    })
  }

  for (const element of parsed.querySelectorAll('img[src], link[href], style, [style]')) {
    if (element.localName === 'img') {
      const path = relativeResource(root, root, element.getAttribute('src') ?? '', 'image')
      if (path) enqueue(path, 'image', (data) => element.setAttribute('src', imageDataUrl(data, path)))
    }
    if (element.localName === 'link' && /^stylesheet$/i.test(element.getAttribute('rel')?.trim() ?? '') &&
        !element.hasAttribute('disabled')) {
      const path = relativeResource(root, root, element.getAttribute('href') ?? '', 'style')
      if (path) enqueue(path, 'style', (content) => {
        const style = parsed.createElement('style')
        const media = element.getAttribute('media')
        if (media) style.media = media
        // style 是原始文本节点，序列化为 srcdoc 前防止文件中的结束标签插入额外标记。
        style.textContent = content.replace(/<(?=\/style)/gi, '\\3c ')
        element.replaceWith(style)
        css(style.textContent, dirname(path), (value) => { style.textContent = value })
      })
    }
    if (element.localName === 'style') css(element.textContent ?? '', root, (value) => { element.textContent = value })
    const inline = element.getAttribute('style')
    if (inline) css(inline, root, (value) => element.setAttribute('style', value))
  }

  // 本地样式表读完可能追加相对于该 CSS 文件的图片任务。
  let next = 0
  async function worker() {
    while (!signal.aborted && next < jobs.length) await jobs[next++]!()
  }
  await Promise.all(Array.from({ length: 3 }, worker))
  if (!signal.aborted) for (const write of finish) write()
  return incomplete
}
