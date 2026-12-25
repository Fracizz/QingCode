import { expect, it } from 'vitest'
import { encodeFrame, FrameDecoder } from './frame'
import { PREVIEW_CHUNK_LIMIT, PreviewChunk, previewAddress, previewEndpoint } from './preview'

it('预览地址只解析目标回环，保留路径、查询参数和锚点', () => {
  expect(previewAddress('5173')?.href).toBe('http://localhost:5173/')
  expect(previewAddress('http://0.0.0.0:3000/a?x=y#page')?.href).toBe('http://localhost:3000/a?x=y#page')
  expect(previewAddress('http://[::1]:8000')?.hostname).toBe('[::1]')
  for (const input of ['0', '65536', 'https://a@localhost', 'file:///x', 'http://localhost.example.com:80', 'http://192.168.1.1']) {
    expect(previewAddress(input)).toBeNull()
  }
  for (const input of [{ host: 'example.org', port: 80 }, { port: '80' }, { port: 65536 }, { port: 0 }]) {
    expect(previewEndpoint(input)).toBeNull()
  }
})

it('预览双向二进制帧与普通帧可混排，读响应与写请求分离', () => {
  const data = new Uint8Array([0, 255, 1, 2, 3])
  const messages = [
    { t: 'req', method: 'preview.write', id: 123, params: new PreviewChunk(data, 7) },
    { t: 'req', id: 124, method: 'ping' },
    { t: 'res', ok: true, id: 125, result: new PreviewChunk(data) },
  ]
  const bytes = Buffer.concat(messages.map(encodeFrame))
  const decoder = new FrameDecoder()
  expect(decoder.push(bytes.subarray(0, 15))).toEqual([])
  expect(decoder.push(bytes.subarray(15))).toEqual(messages)
  expect(() => encodeFrame({ ...messages[0], params: new PreviewChunk(new Uint8Array(PREVIEW_CHUNK_LIMIT + 1), 1) })).toThrow()
  expect(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 1, 2]))).toThrow()
})
