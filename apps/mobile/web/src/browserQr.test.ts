import { decodeWebQr, encodeWebQr } from '@qn/codex-client'
import { describe, expect, it } from 'vitest'
import { browserDesktopLink } from './browserDesktops'
import { scanWebQr } from './browserQr'
import { buildPairingLink, parsePairingLink } from './link'

const ADDRESS = 'http://192.168.20.99:38501/web/'

function raster(rows: string[], angle: number, perspective: number) {
  const width = 370
  const height = 358
  const scale = Math.min(7, 300 / rows.length)
  const data = new Uint8ClampedArray(width * height * 4)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - width / 2
      const dy = y - height / 2
      const u = (dx * cos + dy * sin) / scale
      const v = (-dx * sin + dy * cos) / scale
      const w = 1 - perspective * v / rows.length
      const qx = Math.floor(u / w + rows.length / 2)
      const qy = Math.floor(v / w + rows.length / 2)
      const base = rows[qy]?.[qx] === '1' ? 20 : 236
      const shade = base + Math.round(x / 32 + (x + y) % 4)
      const offset = (y * width + x) * 4
      data[offset] = shade
      data[offset + 1] = shade
      data[offset + 2] = shade
      data[offset + 3] = 255
    }
  }
  return { data, width, height }
}

describe('网页二维码', () => {
  it('读取桌面生成的浅色照片、旋转和透视样本', () => {
    const rows = encodeWebQr(ADDRESS)!
    for (const [angle, perspective] of [[0, 0], [0.15, 0], [-0.21, 0.11], [Math.PI / 2, 0]]) {
      expect(scanWebQr(raster(rows, angle!, perspective!))).toBe(ADDRESS)
    }
  })

  it('纠正数据位损坏，并读取多个数据块交错的链接', () => {
    const long = `https://${'x'.repeat(50)}.${'y'.repeat(50)}.${'z'.repeat(50)}.example.com:8443/web/`
    for (const address of [ADDRESS, long]) {
      const rows = encodeWebQr(address)!
      const damaged = new Set([rows.length - 2, rows.length - 7, rows.length - 12])
      const edge = rows.length - 1
      expect(decodeWebQr(rows.length, (x, y) => (rows[y]![x] === '1') !== (x === edge && damaged.has(y)))).toBe(address)
    }
  })

  it('从照片中读取 Android 也能导入的配对链接', () => {
    const info = { host: '192.168.20.99', port: 38501, fp: 'ab'.repeat(32), name: '测试电脑', code: 'Pair.Code!' }
    const rows = encodeWebQr(buildPairingLink(info))!
    expect(parsePairingLink(scanWebQr(raster(rows, -0.08, 0)))).toEqual(info)
  })

  it('电脑快捷地址只接受新网页来源，拒绝携带凭据和参数的链接', () => {
    const origin = 'http://192.168.20.99:38501'
    expect(browserDesktopLink(ADDRESS, origin)).toBeNull()
    expect(browserDesktopLink('https://example.com', origin)).toBe('https://example.com/web/')
    for (const link of ['javascript:alert(1)', 'https://x:y@example.com/web/', 'https://example.com/web/?code=secret',
      'qingcode-next://pair?v=1', 'https://example.com/private']) {
      expect(browserDesktopLink(link, origin)).toBeNull()
    }
  })
})
