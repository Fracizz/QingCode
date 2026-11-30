import type { FsReadParams, FsReadResult } from './workspace'

export const MAX_UTF8_READ_BYTES = 2 * 1024 * 1024
export const MAX_BASE64_READ_BYTES = 10 * 1024 * 1024
export const BINARY_SAMPLE_BYTES = 8 * 1024

// Windows 上常见 UTF-8 BOM、UTF-16 LE/BE BOM 文本文件；协议只传 utf8 内容，
// 源编码与 BOM 作为元数据回传，客户端写回时原样带回即可无损保存。

export type SourceEncoding = 'utf8' | 'utf16le' | 'utf16be'

export interface TextEncoding {
  encoding: SourceEncoding
  bom: boolean
  bomBytes: number
}

export interface DecodedText {
  content: string
  /** 实际消费的原始字节数（含 BOM），末尾不完整字符/代理项不计入 */
  length: number
}

// 协议入口也会被渲染端加载，模块初始化时只用浏览器可用的字节数组。
const UTF8_BOM = Uint8Array.of(0xef, 0xbb, 0xbf)
const UTF16LE_BOM = Uint8Array.of(0xff, 0xfe)
const UTF16BE_BOM = Uint8Array.of(0xfe, 0xff)

/** 返回 null 表示遇到不支持的编码（如 UTF-32 BOM），调用方按二进制处理。 */
export function detectTextEncoding(head: Uint8Array): TextEncoding | null {
  const b0 = head[0]
  const b1 = head[1]
  const b2 = head[2]
  const b3 = head[3]
  // UTF-32 LE/BE 的 BOM 与 UTF-16 LE 的前两字节重合，先排除。
  if (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00) return null
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) return null
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) {
    return { encoding: 'utf8', bom: true, bomBytes: 3 }
  }
  if (b0 === 0xff && b1 === 0xfe) {
    return { encoding: 'utf16le', bom: true, bomBytes: 2 }
  }
  if (b0 === 0xfe && b1 === 0xff) {
    return { encoding: 'utf16be', bom: true, bomBytes: 2 }
  }
  return { encoding: 'utf8', bom: false, bomBytes: 0 }
}

function swapUtf16(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length - (buf.length % 2))
  for (let i = 0; i + 1 < buf.length; i += 2) {
    out[i] = buf[i + 1]!
    out[i + 1] = buf[i]!
  }
  return out
}

/** Node 只有 utf16le 解码器，BE 先按双字节交换；末尾孤立高代理项回退 2 字节。 */
export function decodeUtf16(data: Uint8Array, littleEndian: boolean): DecodedText {
  let buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (!littleEndian) buf = swapUtf16(buf)
  let length = buf.length - (buf.length % 2)
  if (length >= 2) {
    const last = buf.readUInt16LE(length - 2)
    if (last >= 0xd800 && last <= 0xdbff) length -= 2
  }
  return { content: buf.subarray(0, length).toString('utf16le'), length }
}

/** content 去掉 BOM 并解码为 utf8；length 为原始字节数，供 offset 续读使用。 */
export function decodeText(
  data: Uint8Array,
  info: TextEncoding,
  hasBomAtStart: boolean,
): DecodedText {
  const skip = hasBomAtStart ? info.bomBytes : 0
  const body = data.subarray(skip)
  if (info.encoding === 'utf8') {
    const safe = utf8SafeLength(body)
    return {
      content: Buffer.from(body.subarray(0, safe)).toString('utf8'),
      length: skip + safe,
    }
  }
  const decoded = decodeUtf16(body, info.encoding === 'utf16le')
  return { content: decoded.content, length: skip + decoded.length }
}

export function encodeText(content: string, encoding: SourceEncoding, bom: boolean): Buffer {
  if (encoding === 'utf8') {
    const body = Buffer.from(content, 'utf8')
    return bom ? Buffer.concat([UTF8_BOM, body]) : body
  }
  const body = Buffer.from(content, 'utf16le')
  const bytes = encoding === 'utf16be' ? swapUtf16(body) : body
  return bom
    ? Buffer.concat([encoding === 'utf16be' ? UTF16BE_BOM : UTF16LE_BOM, bytes])
    : bytes
}

/** UTF-16 按双字节码元寻址，奇数偏移回退到 BOM 之后的偶数边界。 */
export function alignUtf16Offset(offset: number, bomBytes: number): number {
  if (offset < bomBytes) return 0
  const relative = offset - bomBytes
  return bomBytes + relative - (relative % 2)
}

/** 抽样里出现 NUL 或大量非法 UTF-8 序列即视为二进制，避免把图片当文本返回。 */
export function looksBinary(sample: Uint8Array, limit = BINARY_SAMPLE_BYTES): boolean {
  const buf = Buffer.from(sample.buffer, sample.byteOffset, Math.min(sample.byteLength, limit))
  if (buf.length === 0) return false
  if (buf.includes(0)) return true
  const text = buf.toString('utf8')
  let replacements = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) replacements++
  }
  return replacements / Math.max(1, text.length) > 0.05
}

/** 返回可安全解码为 utf8 的字节数：末尾被截断的多字节字符整段回退。 */
export function utf8SafeLength(buf: Uint8Array): number {
  let i = 0
  while (i < buf.length) {
    const lead = buf[i]!
    let need = 1
    if (lead >= 0xc2 && lead <= 0xdf) need = 2
    else if (lead >= 0xe0 && lead <= 0xef) need = 3
    else if (lead >= 0xf0 && lead <= 0xf4) need = 4
    else {
      // ASCII、孤立续字节与非法首字节交给解码器替换，不影响后续边界。
      i++
      continue
    }
    if (i + need > buf.length) return i
    let complete = true
    for (let j = 1; j < need; j++) {
      const next = buf[i + j]!
      if (next < 0x80 || next > 0xbf) {
        complete = false
        break
      }
    }
    i += complete ? need : 1
  }
  return buf.length
}

/** 将同一版本的文件字节转换成预览响应，读取方式由调用方提供。 */
export async function readFilePreview(
  readRange: (offset: number, length: number) => Promise<Buffer>,
  size: number,
  params: { offset: number; length: number; encoding?: FsReadParams['encoding'] },
): Promise<Omit<FsReadResult, 'path' | 'mtimeMs'>> {
  if (params.encoding === 'base64') {
    const data = await readRange(params.offset, params.length)
    return {
      content: data.toString('base64'),
      encoding: 'base64',
      size,
      offset: params.offset,
      length: data.length,
      truncated: params.offset + data.length < size,
      binary: false,
    }
  }
  const head = await readRange(0, BINARY_SAMPLE_BYTES)
  const detected = detectTextEncoding(head)
  // BOM 之后仍可能是二进制内容；UTF-16 的 NUL 是正常码元，不参与二进制抽样。
  const sample = detected?.encoding === 'utf8' && detected.bom
    ? head.subarray(detected.bomBytes)
    : head
  const binary =
    params.encoding === undefined &&
    (detected === null || (detected.encoding === 'utf8' && looksBinary(sample)))
  if (binary) {
    return {
      content: '',
      encoding: 'utf8',
      size,
      offset: params.offset,
      length: 0,
      truncated: params.offset < size,
      binary: true,
    }
  }
  const info = detected ?? { encoding: 'utf8' as const, bom: false, bomBytes: 0 }
  const utf16 = info.encoding !== 'utf8'
  const offset = utf16 ? alignUtf16Offset(params.offset, info.bomBytes) : params.offset
  const data = await readRange(offset, params.length)
  const decoded = decodeText(data, info, info.bom && offset === 0)
  return {
    content: decoded.content,
    encoding: 'utf8',
    size,
    offset,
    length: decoded.length,
    truncated: offset + decoded.length < size,
    binary: false,
    ...(info.bom ? { bom: true } : {}),
    ...(utf16 ? { sourceEncoding: info.encoding as 'utf16le' | 'utf16be' } : {}),
  }
}
