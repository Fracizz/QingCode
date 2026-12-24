import { constants, createDeflateRaw, createInflateRaw, type DeflateRaw, type InflateRaw } from 'node:zlib'
import type { ByteCodec, CreateCodec } from './node'

// 依赖 node:zlib，不从 index.ts 导出，避免打进浏览器产物。

/** hello / welcome 里声明的压缩方式：整条连接共用一个 raw deflate 流，每条消息后同步冲刷。 */
export const COMPRESSION = 'deflate-raw'

function codec(stream: DeflateRaw | InflateRaw, onData: (b: Uint8Array) => void, onError: (e: Error) => void): ByteCodec {
  let destroyed = false
  stream.on('data', (b: Buffer) => { if (!destroyed) onData(b) })
  stream.on('error', (e) => { if (!destroyed) onError(e) })
  return {
    write(b, done) {
      if (!destroyed) stream.write(b, () => { if (!destroyed) done?.() })
    },
    flush(done) {
      if (destroyed) return done()
      // 空写入排在已有内容之后；setImmediate 等最后一段 data 交付。
      stream.write(Buffer.alloc(0), () => setImmediate(done))
    },
    destroy() {
      destroyed = true
      stream.destroy()
    },
  }
}

// 流式回复是大量小消息，共用上下文才压得动；逐条冲刷保证不攒延迟。
export const deflateCodec: CreateCodec = (onData, onError) =>
  codec(createDeflateRaw({ level: 6, flush: constants.Z_SYNC_FLUSH }), onData, onError)

export const inflateCodec: CreateCodec = (onData, onError) => codec(createInflateRaw(), onData, onError)
