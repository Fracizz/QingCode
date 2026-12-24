import { expect, it } from 'vitest'
import { forwardedPreviewUrl } from './browserPreview'

const forwarded = 'http://127.0.0.1:24567'
const map = (url: string, original = 'http://localhost:5173') => forwardedPreviewUrl(new URL(url), new URL(original), forwarded)

it('指向同一服务的地址换成转发地址，保留路径、参数和片段', () => {
  expect(map('http://localhost:5173/login?next=%2F#/home')).toBe(`${forwarded}/login?next=%2F#/home`)
  for (const host of ['127.0.0.1', '[::1]', '0.0.0.0']) expect(map(`http://${host}:5173/`)).toBe(`${forwarded}/`)
  expect(map('http://localhost/a', 'http://127.0.0.1')).toBe(`${forwarded}/a`)
})

it('其他端口、协议和外部站点不改写', () => {
  for (const url of ['http://localhost:8080/', 'https://localhost:5173/', 'http://example.com:5173/', 'http://localhost.example.com:5173/']) {
    expect(map(url)).toBeNull()
  }
})
