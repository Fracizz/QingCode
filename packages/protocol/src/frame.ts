import { PREVIEW_CHUNK_LIMIT, PreviewChunk } from './preview'
import { MAX_FRAME_BYTES } from './constants'
import { isNumber, isRecord } from './guards'
import { BINARY_CHUNK_BYTES, BinaryFileChunk } from './workspace'

export class FrameError extends Error {
  readonly code: 'oversize' | 'json'

  constructor(code: 'oversize' | 'json', message: string) {
    super(message)
    this.name = 'FrameError'
    this.code = code
  }
}

const utf8Encoder = new TextEncoder()
// fatal 让非法 UTF-8 与非法 JSON 一样走协议错误分支，避免把乱码当成消息。
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

// 协议 2 下载响应沿用大端长度头。NUL 不可能是 JSON 的首字节，LF 分隔元数据和原始内容。
function encodeFileResponse(id: number, chunk: BinaryFileChunk): Uint8Array {
  const { size, version, length, content } = chunk
  const header = utf8Encoder.encode(`\0${JSON.stringify({ id, size, version, length })}\n`)
  if (header.length > 1024 || length > BINARY_CHUNK_BYTES) throw new FrameError('oversize', 'file chunk too large')
  const frame = new Uint8Array(4 + header.length + length)
  new DataView(frame.buffer).setUint32(0, frame.length - 4, false)
  frame.set(header, 4)
  frame.set(content, 4 + header.length)
  return frame
}

function decodeFileResponse(payload: Uint8Array): unknown {
  const end = payload.subarray(0, 1024).indexOf(10)
  if (end < 0) throw new Error('missing file chunk header')
  const meta: unknown = JSON.parse(utf8Decoder.decode(payload.subarray(1, end)))
  const content = payload.subarray(end + 1)
  if (!isRecord(meta) || !isNumber(meta.id) || !isNumber(meta.size) || !Number.isSafeInteger(meta.size) ||
      meta.size < content.length || typeof meta.version !== 'string' || !meta.version || meta.version.length > 160 ||
      meta.length !== content.length || content.length > BINARY_CHUNK_BYTES) {
    throw new Error('invalid file chunk')
  }
  return { t: 'res', id: meta.id, ok: true, result: new BinaryFileChunk(content, meta.size, meta.version) }
}

/** 压缩流的一段。0x01 不可能是 JSON 的首字节；只在握手协商后发送，旧版本不会收到。 */
export class CompressedChunk {
  constructor(readonly bytes: Uint8Array) {}
}

export function encodeCompressedFrame(bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + bytes.byteLength)
  new DataView(frame.buffer).setUint32(0, bytes.byteLength + 1, false)
  frame[4] = 1
  frame.set(bytes, 5)
  return frame
}

// preview.check 确认支持后才发 0x02。二进制数据不经过 JSON，也不会混入聊天事件。
function previewFrame(id: number, chunk: PreviewChunk): Uint8Array {
  const { channel, bytes } = chunk
  if (!Number.isSafeInteger(channel) || channel < 0 || channel > 0xffffffff || bytes.length > PREVIEW_CHUNK_LIMIT) {
    throw new FrameError('oversize', 'invalid preview chunk')
  }
  const frame = new Uint8Array(17 + bytes.length)
  const view = new DataView(frame.buffer)
  view.setUint32(0, frame.length - 4)
  frame[4] = 2
  view.setFloat64(5, id)
  view.setUint32(13, channel)
  frame.set(bytes, 17)
  return frame
}

function decodePreview(payload: Uint8Array): unknown {
  if (payload.length < 13 || payload.length > PREVIEW_CHUNK_LIMIT + 13) throw new Error('invalid preview chunk')
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const id = view.getFloat64(1)
  if (!Number.isSafeInteger(id)) throw new Error('invalid preview id')
  const chunk = new PreviewChunk(payload.subarray(13), view.getUint32(9))
  return chunk.channel ? { t: 'req', id, method: 'preview.write', params: chunk } : { t: 'res', id, ok: true, result: chunk }
}

export function encodeFrame(msg: unknown): Uint8Array {
  if (isRecord(msg) && isNumber(msg.id)) {
    if (msg.t === 'req' && msg.method === 'preview.write' && msg.params instanceof PreviewChunk && msg.params.channel) return previewFrame(msg.id, msg.params)
    if (msg.t === 'res' && msg.ok === true && msg.result instanceof PreviewChunk && !msg.result.channel) return previewFrame(msg.id, msg.result)
  }
  if (isRecord(msg) && msg.t === 'res' && msg.ok === true && isNumber(msg.id) && msg.result instanceof BinaryFileChunk) {
    return encodeFileResponse(msg.id, msg.result)
  }
  let json: string
  try {
    const serialized = JSON.stringify(msg)
    // JSON.stringify 对 undefined、函数、Symbol 返回 undefined，序列化后不是合法 JSON 文本。
    if (typeof serialized !== 'string') {
      throw new TypeError('value is not JSON-serializable')
    }
    json = serialized
  } catch (cause) {
    throw new FrameError('json', `encodeFrame: ${describe(cause)}`)
  }

  const payload = utf8Encoder.encode(json)
  if (payload.byteLength > MAX_FRAME_BYTES) {
    throw new FrameError('oversize', `frame is ${payload.byteLength} bytes, limit is ${MAX_FRAME_BYTES}`)
  }

  const frame = new Uint8Array(4 + payload.byteLength)
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false)
  frame.set(payload, 4)
  return frame
}

export class FrameDecoder {
  private chunks: Uint8Array[] = []
  private buffered = 0

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength > 0) {
      // 流实现可能复用缓冲区（Node Buffer 的 slice 还是视图），必须复制后再持有。
      this.chunks.push(new Uint8Array(chunk))
      this.buffered += chunk.byteLength
    }

    const messages: unknown[] = []
    while (this.buffered >= 4) {
      const length = this.peekLength()
      // 先看头部长度再等负载，避免为超限帧缓存最多 4GiB 数据。
      if (length > MAX_FRAME_BYTES) {
        this.reset()
        throw new FrameError('oversize', `frame is ${length} bytes, limit is ${MAX_FRAME_BYTES}`)
      }
      if (this.buffered < 4 + length) break

      const frame = this.consume(4 + length)
      let msg: unknown
      try {
        const payload = frame.subarray(4)
        msg = payload[0] === 0 ? decodeFileResponse(payload)
          : payload[0] === 1 ? new CompressedChunk(payload.subarray(1))
            : payload[0] === 2 ? decodePreview(payload)
              : JSON.parse(utf8Decoder.decode(payload))
      } catch (cause) {
        this.reset()
        throw new FrameError('json', `invalid frame payload: ${describe(cause)}`)
      }
      messages.push(msg)
    }
    return messages
  }

  /** 正在接收、尚未收齐的帧的总长度；没有时为 0。 */
  get incomplete(): number {
    return this.buffered >= 4 ? this.peekLength() : 0
  }

  private peekLength(): number {
    const header = new Uint8Array(4)
    let offset = 0
    for (const chunk of this.chunks) {
      const take = Math.min(4 - offset, chunk.byteLength)
      header.set(chunk.subarray(0, take), offset)
      offset += take
      if (offset === 4) break
    }
    return new DataView(header.buffer).getUint32(0, false)
  }

  private consume(size: number): Uint8Array {
    const out = new Uint8Array(size)
    let offset = 0
    while (offset < size) {
      const first = this.chunks[0]
      if (!first) break
      const take = Math.min(size - offset, first.byteLength)
      out.set(first.subarray(0, take), offset)
      offset += take
      if (take === first.byteLength) this.chunks.shift()
      else this.chunks[0] = first.subarray(take)
    }
    this.buffered -= size
    return out
  }

  private reset(): void {
    this.chunks = []
    this.buffered = 0
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
