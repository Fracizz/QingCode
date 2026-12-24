import { EventEmitter } from 'node:events'
import type { Client } from 'ssh2'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sftpUpload, watchLiveness } from './sshTransport'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function fakeSocket() {
  return Object.assign(new EventEmitter(), { bytesRead: 0, bytesWritten: 0, writableLength: 0, destroy: vi.fn() })
}
const watch = (socket: ReturnType<typeof fakeSocket>) => { watchLiveness(socket as unknown as Parameters<typeof watchLiveness>[0]) }

it.each(['收到字节', '积压仍在减少'])('慢网上传超过一分钟，%s时保持连接', (evidence) => {
  const socket = fakeSocket()
  socket.bytesWritten = 2_000_000
  socket.writableLength = 2_000_000
  watch(socket)
  for (let i = 0; i < 20; i++) {
    if (evidence === '收到字节') socket.bytesRead += 1
    else socket.writableLength -= 10_000
    vi.advanceTimersByTime(15_000)
  }
  expect(socket.destroy).not.toHaveBeenCalled()
})

it('连接上没有任何数据流动时判定断开，探测包写入本机缓冲不算', () => {
  const socket = fakeSocket()
  watch(socket)
  for (let i = 0; i < 3; i++) {
    socket.bytesWritten += 50
    vi.advanceTimersByTime(15_000)
  }
  expect(socket.destroy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(15_000)
  expect(socket.destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'Keepalive timeout' }))
  socket.emit('close')
  vi.advanceTimersByTime(60_000)
  expect(socket.destroy).toHaveBeenCalledOnce()
})

it('上传中连接断开时立即失败，不等总时限', async () => {
  const client = Object.assign(new EventEmitter(), {
    sftp: (cb: (err: undefined, sftp: object) => void) => cb(undefined, { fastPut() {}, end() {} }),
  })
  const upload = sftpUpload(client as unknown as Client, 'a', 'b')
  client.emit('error', new Error('Keepalive timeout'))
  await expect(upload).rejects.toThrow('上传 server 失败：Keepalive timeout')
  expect(client.listenerCount('error') + client.listenerCount('close')).toBe(0)
})
