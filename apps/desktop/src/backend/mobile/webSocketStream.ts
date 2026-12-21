import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const TEXT = 0x81
const CLOSE = 0x88

function header(opcode: number, length: number): Buffer {
  if (length < 126) return Buffer.from([opcode, length])
  const extended = length <= 0xffff
  const head = Buffer.alloc(extended ? 4 : 10)
  head[0] = opcode
  head[1] = extended ? 126 : 127
  if (extended) head.writeUInt16BE(length, 2)
  else head.writeBigUInt64BE(BigInt(length), 2)
  return head
}

/** 握手请求是否合法，返回应答用的摘要。 */
export function webSocketAccept(req: IncomingMessage): string | null {
  const key = req.headers['sec-websocket-key']
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) return null
  return createHash('sha1').update(key + ACCEPT_GUID).digest('base64')
}

/**
 * 只下发文本的 WebSocket。上行走普通 POST，因此浏览器除关闭帧外不会发来数据，收到任何内容都按关闭处理。
 */
export class WebSocketStream {
  constructor(private readonly socket: Duplex, accept: string) {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('data', () => this.end())
    socket.on('end', () => this.end())
  }

  /** 与 Writable.write 相同，返回 false 时应等待 drain。 */
  write(text: string): boolean {
    if (!this.socket.writable) return false
    const body = Buffer.from(text)
    this.socket.cork()
    this.socket.write(header(TEXT, body.length))
    const ready = this.socket.write(body)
    this.socket.uncork()
    return ready
  }

  end(): void {
    if (this.socket.writable) this.socket.end(header(CLOSE, 0))
  }
}
