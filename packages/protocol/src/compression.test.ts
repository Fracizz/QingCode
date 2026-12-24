import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { attachFramedStream, BinaryFileChunk, encodeFrame, type FramedStream } from './index'
import { deflateCodec, inflateCodec } from './compression'

/** 按 step 字节切碎投递，模拟网络分段；可暂停以模拟写阻塞。 */
class Pipe extends EventEmitter implements FramedStream {
  peer!: Pipe
  sent = 0
  full = false
  constructor(private readonly step = Infinity) { super() }
  write(b: Uint8Array): boolean {
    this.sent += b.byteLength
    for (let i = 0; i < b.byteLength; i += Math.min(this.step, b.byteLength)) this.peer.emit('data', b.slice(i, i + this.step))
    return !this.full
  }
  destroy(): void { this.emit('close') }
}

function pair(step?: number) {
  const server = new Pipe(step)
  const client = new Pipe(step)
  server.peer = client
  client.peer = server
  return { server, client }
}

describe('连接压缩', () => {
  it('明文之后切换压缩，切碎投递仍按序还原，包括文件块', async () => {
    const { server, client } = pair(7)
    const got: unknown[] = []
    attachFramedStream(client, { onMessage: (m) => got.push(m), onClose() {}, inflate: inflateCodec })
    const conn = attachFramedStream(server, { onMessage() {}, onClose() {} })
    const bytes = new Uint8Array(randomBytes(3000))
    conn.send({ t: 'welcome' })
    conn.compress(deflateCodec)
    for (let n = 0; n < 200; n++) conn.send({ t: 'evt', n, text: '你好' })
    conn.send({ t: 'res', id: 9, ok: true, result: new BinaryFileChunk(bytes, 3000, 'v1') })
    await vi.waitFor(() => expect(got).toHaveLength(202))
    expect(got.slice(0, 201)).toEqual([{ t: 'welcome' }, ...Array.from({ length: 200 }, (_, n) => ({ t: 'evt', n, text: '你好' }))])
    expect((got[201] as { result: BinaryFileChunk }).result.content).toEqual(bytes)
  })

  it('大量小消息共用上下文，体积明显缩小', async () => {
    const { server, client } = pair()
    const got: unknown[] = []
    attachFramedStream(client, { onMessage: (m) => got.push(m), onClose() {}, inflate: inflateCodec })
    const conn = attachFramedStream(server, { onMessage() {}, onClose() {} })
    conn.compress(deflateCodec)
    let raw = 0
    for (let seq = 0; seq < 200; seq++) {
      const msg = { t: 'codex.recv', seq, msg: { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: `字${seq}` } } }
      raw += encodeFrame(msg).byteLength
      conn.send(msg)
    }
    await vi.waitFor(() => expect(got).toHaveLength(200))
    expect(server.sent).toBeLessThan(raw / 4)
  })

  it('断开前已收到的压缩内容先交付，再通知关闭', async () => {
    const { server, client } = pair()
    const log: unknown[] = []
    attachFramedStream(client, { onMessage: (m) => log.push(m), onClose: () => log.push('closed'), inflate: inflateCodec })
    const write = vi.spyOn(server, 'write')
    const conn = attachFramedStream(server, { onMessage() {}, onClose() {} })
    conn.compress(deflateCodec)
    conn.send({ t: 'error', code: 'server_restart' })
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    client.emit('end')
    client.emit('close')
    await vi.waitFor(() => expect(log).toEqual([{ t: 'error', code: 'server_restart' }, 'closed']))
  })

  it('未协商时收到压缩帧、压缩数据损坏都按连接错误关闭', async () => {
    for (const inflate of [undefined, inflateCodec]) {
      const client = new Pipe()
      const onClose = vi.fn()
      attachFramedStream(client, { onMessage() {}, onClose, ...(inflate ? { inflate } : {}) })
      client.emit('data', new Uint8Array([0, 0, 0, 4, 1, 0xff, 0xff, 0xff]))
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith(expect.any(Error)))
      expect(onClose).toHaveBeenCalledOnce()
    }
  })

  it('写阻塞解除后才放行批量发送', async () => {
    const { server, client } = pair()
    attachFramedStream(client, { onMessage() {}, onClose() {}, inflate: inflateCodec })
    const conn = attachFramedStream(server, { onMessage() {}, onClose() {} })
    conn.compress(deflateCodec)
    server.full = true
    conn.send({ text: randomBytes(300_000).toString('base64') })
    const ready = vi.fn()
    void conn.whenWritable().then(ready)
    await vi.waitFor(() => expect(server.sent).toBeGreaterThan(250_000))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ready).not.toHaveBeenCalled()
    server.emit('drain')
    await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(true))
  })
})

it.each([false, true])('接收大帧途中报告进展，小帧不报告（压缩 %s）', async (compressed) => {
  const { server, client } = pair(4096)
  const onReceiving = vi.fn()
  const got: unknown[] = []
  attachFramedStream(client, { onMessage: (m) => got.push(m), onClose() {}, onReceiving, inflate: inflateCodec })
  const conn = attachFramedStream(server, { onMessage() {}, onClose() {} })
  if (compressed) conn.compress(deflateCodec)
  conn.send({ text: 'a'.repeat(10_000) })
  await vi.waitFor(() => expect(got).toHaveLength(1))
  expect(onReceiving).not.toHaveBeenCalled()
  conn.send({ text: randomBytes(100_000).toString('base64') })
  await vi.waitFor(() => expect(got).toHaveLength(2))
  expect(onReceiving).toHaveBeenCalled()
})
