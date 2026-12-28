import { CompressedChunk, encodeCompressedFrame, encodeFrame, FrameDecoder, FrameError } from './frame'
import { MAX_FRAME_BYTES } from './constants'

/** 结构化的双工流；只依赖方法形状，浏览器/Node 的 socket 都能接入。 */
export interface FramedStream {
  readonly writableLength?: number
  write(b: Uint8Array): boolean
  on(ev: 'data', cb: (b: Uint8Array) => void): unknown
  on(ev: 'close' | 'end' | 'drain', cb: () => void): unknown
  on(ev: 'error', cb: (e: Error) => void): unknown
  destroy(): void
}

/** 有状态的字节变换（压缩或解压）。实现依赖 node:zlib，由 Node 侧传入，见 compression.ts。 */
export interface ByteCodec {
  /** done 在这段内容处理完后回调 */
  write(b: Uint8Array, done?: () => void): void
  /** 已写入的内容全部输出后回调 */
  flush(done: () => void): void
  destroy(): void
}

export type CreateCodec = (onData: (b: Uint8Array) => void, onError: (e: Error) => void) => ByteCodec

export interface FramedHandlers {
  onMessage(msg: unknown): void
  onClose(err?: Error): void
  /** 正在接收一个较大的帧。慢网下据此延长等待，不把传输中的回包判为超时。 */
  onReceiving?(): void
  /** 提供后可接收对端的压缩帧 */
  inflate?: CreateCodec
}

export interface FramedConnection {
  send(msg: unknown): void
  whenWritable(): Promise<boolean>
  /** 此后发送的内容全部压缩。只能在对端声明支持后调用。 */
  compress(create: CreateCodec): void
  close(): void
}

/** 小于该长度的帧很快收完，不算「正在接收」。 */
const LARGE_FRAME_BYTES = 32 * 1024
/** 等待压缩的内容超过该值时，回放等批量发送先停下。 */
const CODEC_BACKLOG_BYTES = 256 * 1024

export function attachFramedStream(stream: FramedStream, handlers: FramedHandlers): FramedConnection {
  const decoder = new FrameDecoder()
  let inflate: ByteCodec | undefined
  let deflate: ByteCodec | undefined
  /** 已交给压缩、尚未处理完的字节数 */
  let deflating = 0
  let closed = false
  let blocked = false
  let wait: Promise<boolean> | undefined
  let resolveWait: ((ready: boolean) => void) | undefined

  // 解码错误、流结束、主动关闭都走同一出口，保证 onClose 只触发一次。
  const close = (err?: Error): void => {
    if (closed) return
    closed = true
    deflate?.destroy()
    inflate?.destroy()
    resolveWait?.(false)
    resolveWait = undefined
    wait = undefined
    // 底层 destroy 失败不能吞掉关闭通知，否则调用方会一直等 Promise。
    try {
      stream.destroy()
    } catch {
      // 连接已经判定关闭，底层异常无需再上报。
    }
    handlers.onClose(err)
  }

  const receive = (source: FrameDecoder, b: Uint8Array): void => {
    if (closed) return
    let messages: unknown[]
    try {
      messages = source.push(b)
    } catch (cause) {
      close(cause instanceof Error ? cause : new Error(String(cause)))
      return
    }
    for (const msg of messages) {
      if (closed) return
      if (msg instanceof CompressedChunk) {
        const codec = source === decoder ? inflater() : undefined
        if (!codec) return close(new FrameError('json', 'unexpected compressed frame'))
        codec.write(msg.bytes)
      } else handlers.onMessage(msg)
    }
    if (!closed && source.incomplete >= LARGE_FRAME_BYTES) handlers.onReceiving?.()
  }
  const inflater = (): ByteCodec | undefined => {
    if (!inflate && handlers.inflate) {
      const inner = new FrameDecoder()
      inflate = handlers.inflate((b) => receive(inner, b), close)
    }
    return inflate
  }
  const ended = (): void => {
    // 解压是异步的，先交付断开前已收到的内容。
    if (inflate && !closed) inflate.flush(() => close())
    else close()
  }
  const writable = (): boolean => !blocked && deflating < CODEC_BACKLOG_BYTES
  const release = (): void => {
    if (!resolveWait || !writable()) return
    resolveWait(true)
    resolveWait = undefined
    wait = undefined
  }

  stream.on('data', (b: Uint8Array) => {
    if (!closed) receive(decoder, toBytes(b))
  })
  stream.on('error', (e: Error) => close(e))
  stream.on('close', ended)
  stream.on('end', ended)
  stream.on('drain', () => {
    blocked = false
    release()
  })

  return {
    send(msg: unknown): void {
      if (closed) return
      const frame = encodeFrame(msg)
      if ((stream.writableLength ?? 0) + deflating + frame.byteLength > MAX_FRAME_BYTES + 64 * 1024) {
        close(new Error('连接积压超过写入上限'))
        return
      }
      if (deflate) {
        deflating += frame.byteLength
        deflate.write(frame, () => {
          deflating -= frame.byteLength
          release()
        })
      }
      else if (!stream.write(frame)) blocked = true
    },
    whenWritable(): Promise<boolean> {
      if (closed || writable()) return Promise.resolve(!closed)
      wait ??= new Promise<boolean>((resolve) => { resolveWait = resolve })
      return wait
    },
    compress(create: CreateCodec): void {
      if (closed || deflate) return
      deflate = create((b) => {
        if (closed) return
        if (!stream.write(encodeCompressedFrame(b))) blocked = true
      }, close)
    },
    close(): void {
      close()
    },
  }
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  // 少数流在 setEncoding 后会给字符串，仍按 UTF-8 字节处理。
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  throw new TypeError('framed stream data must be bytes')
}
