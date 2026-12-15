import { expect, it } from 'vitest'
import { messageImageScale, reduceTextColors, xmlSafe } from './messageImage'

it('常规回复用 2 倍清晰度，长回复逐步降低，1 倍仍超限时放弃', () => {
  expect(messageImageScale(800, 1000)).toBe(2)
  const long = messageImageScale(800, 15_000)!
  expect(long).toBeGreaterThan(1)
  expect(long).toBeLessThan(2)
  expect(800 * long * 15_000 * long).toBeLessThanOrEqual(24_000_001)
  expect(messageImageScale(800, 31_000)).toBeNull()
  expect(messageImageScale(400, 33_000)).toBeNull()
})

it('去掉 XML 不接受的字符，保留换行、制表符和表情', () => {
  expect(xmlSafe('a\x1b[31m\x00\n\tb🚀￾')).toBe('a[31m\n\tb🚀')
  expect(xmlSafe('\ud800x')).toBe('�x')
})

it('文字颜色归并色阶，相近的底色保持原色', () => {
  const width = 200
  const data = new Uint8ClampedArray(width * 4)
  const paint = (from: number, to: number, value: number) => {
    for (let x = from; x < to; x++) data.set([value, value, value, 255], x * 4)
  }
  paint(0, 90, 24)
  paint(90, 95, 226)
  paint(95, 98, 20)
  paint(98, 200, 20)
  paint(120, 122, 101)
  reduceTextColors(data, width)
  const at = (x: number) => Array.from(data.slice(x * 4, x * 4 + 4))
  expect(at(0)).toEqual([24, 24, 24, 255])
  expect(at(92)).toEqual([224, 224, 224, 255])
  expect(at(96)).toEqual([20, 20, 20, 255])
  expect(at(120)).toEqual([104, 104, 104, 255])
})
