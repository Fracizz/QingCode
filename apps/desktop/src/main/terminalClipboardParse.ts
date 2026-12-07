// 终端粘贴附件的纯解析逻辑：不 import electron，便于在 Node 下单测。
// Electron 45 把 clipboard 改成 W3C 异步接口（clipboard.read() / ClipboardItem.getType()），
// I/O 与「把 MIME 数据解释成本机路径」分开，后者全部放这里。
import { fileURLToPath } from 'node:url'

/** 文件列表格式可能夹带大段无关数据，只读前 256 KiB。 */
export const FILE_LIST_MAX_BYTES = 256 * 1024

/** text/uri-list：每行一个 URL，# 开头是注释；只认 file:// 且能转成本机绝对路径的项。 */
export function filePathsFromUriList(text: string, platform: NodeJS.Platform = process.platform): string[] {
  const paths: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (!/^file:/i.test(line)) return []
    try {
      paths.push(fileURLToPath(line, { windows: platform === 'win32' }))
    } catch {
      return []
    }
  }
  return paths
}

/** Explorer 的 FileNameW：UTF-16LE、以 NUL 结尾的单个路径。 */
export function decodeFileNameW(buffer: Buffer): string | null {
  if (!buffer.byteLength || buffer.byteLength > FILE_LIST_MAX_BYTES) return null
  const text = buffer.toString('utf16le').replace(/\0[\s\S]*$/, '')
  return /^(?:[A-Za-z]:\\|\\\\[^\\]+\\)/.test(text) ? text : null
}

const XML_ENTITIES: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' }

/** Finder 的 NSFilenamesPboardType plist 列出全部复制的文件。 */
export function pathsFromFilenamesPlist(xml: string): string[] {
  return Array.from(xml.matchAll(/<string>([^<]*)<\/string>/g), (match) => match[1]!.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|apos|gt|lt|quot));/g,
    (_entity, decimal?: string, hex?: string, name?: string) => decimal
      ? String.fromCodePoint(Number(decimal))
      : hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : XML_ENTITIES[name ?? '']!,
  )).filter((path) => path.startsWith('/'))
}

// Electron 45 已删除 readBuffer()，但保留读取「原始 OS 剪贴板格式」的官方入口：
// 伪 MIME「electron application/osclipboard;format="<原生格式名>"」（见 electron.d.ts 的 has() 说明，
// 以及 electron_api_clipboard.cc 里 %s;format="%s" 的拼装）。ClipboardItem.getType(该伪 MIME) 取回 Blob。
const OS_CLIPBOARD_PREFIX = 'electron application/osclipboard;format="'

/** 由原生格式名拼出 Electron 45 的伪 MIME。 */
export function osClipboardType(format: string): string {
  return `${OS_CLIPBOARD_PREFIX}${format}"`
}

/** 从伪 MIME 反解出原生格式名；不是伪 MIME 时返回 null。 */
export function rawOsClipboardFormat(type: string): string | null {
  return type.startsWith(OS_CLIPBOARD_PREFIX) && type.endsWith('"')
    ? type.slice(OS_CLIPBOARD_PREFIX.length, -1)
    : null
}

/**
 * 各平台「复制文件」可能出现的逻辑格式，按优先级排列。
 * text/uri-list 是 Electron 45 映射文件名后的标准 MIME；后面的原生格式作为回退，
 * 只有平台确实把它们放进 ClipboardItem.types（或允许 getType）时才取得到。
 */
export function copiedFileFormats(platform: NodeJS.Platform): readonly string[] {
  switch (platform) {
    case 'win32': return ['text/uri-list', 'FileNameW']
    case 'darwin': return ['text/uri-list', 'NSFilenamesPboardType', 'public.file-url']
    default: return ['text/uri-list', 'x-special/gnome-copied-files']
  }
}

/**
 * 在 ClipboardItem.types 里找某逻辑格式对应的真实类型字符串：
 * 优先标准 MIME，其次 Electron 的 osclipboard 伪 MIME；都没有时返回 null，由调用方做兜底尝试。
 */
export function clipboardTypeFor(types: readonly string[], format: string): string | null {
  if (types.includes(format)) return format
  const raw = osClipboardType(format)
  return types.includes(raw) ? raw : null
}

/** 选一个可转成 PNG 的图片类型；优先 Electron 直接给出的 image/png。 */
export function clipboardImageType(types: readonly string[]): string | null {
  if (types.includes('image/png')) return 'image/png'
  return types.find((type) => /^image\//i.test(type)) ?? null
}

export type ClipboardFormats = Readonly<Record<string, Buffer>>

/** 纯解析：把从 ClipboardItem 取回的若干逻辑格式数据转成本机绝对路径，取第一个非空结果。 */
export function filePathsFromFormats(formats: ClipboardFormats, platform: NodeJS.Platform = process.platform): string[] {
  for (const format of copiedFileFormats(platform)) {
    const data = formats[format]
    if (!data || !data.byteLength || data.byteLength > FILE_LIST_MAX_BYTES) continue
    const text = data.toString('utf8')
    let paths: string[] = []
    switch (format) {
      case 'text/uri-list':
        paths = filePathsFromUriList(text, platform)
        break
      // Nautilus 等：首行是 copy/cut，后面才是 file:// 列表。
      case 'x-special/gnome-copied-files':
        paths = filePathsFromUriList(text.split(/\r?\n/).slice(1).join('\n'), platform)
        break
      case 'NSFilenamesPboardType':
        paths = pathsFromFilenamesPlist(text)
        break
      case 'public.file-url':
        paths = filePathsFromUriList(text.trim(), platform)
        break
      case 'FileNameW': {
        const path = decodeFileNameW(data)
        paths = path ? [path] : []
        break
      }
      default:
        continue
    }
    if (paths.length) return paths
  }
  return []
}

/** 剪贴板截图的文件名：本地时间到毫秒，避免同批次重名。 */
export function clipboardImageName(now: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `clipboard-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}.png`
}
