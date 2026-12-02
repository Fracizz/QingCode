import { afterEach, expect, it, vi } from 'vitest'
import { prepareBrowserImages, rasterHeader } from './browserImages'

function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes.set(new TextEncoder().encode('IHDR'), 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

const heicHeader = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 105, 102, 49, 0, 0, 0, 0, 104, 101, 105, 99])

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('按文件头识别照片类型和尺寸，JPEG 跳过 EXIF 后读取真实尺寸', () => {
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe1, 0, 6, 0xff, 0xc0, 0, 0,
    0xff, 0xc2, 0, 8, 8, 0x0b, 0xb8, 0x0f, 0xa0, 1,
  ])
  const webp = new Uint8Array(30)
  webp.set(new TextEncoder().encode('RIFF'))
  webp.set(new TextEncoder().encode('WEBPVP8X'), 8)
  webp.set([0x7f, 0x02, 0, 0xdf, 1, 0], 24)
  expect(rasterHeader(jpeg)).toEqual({ mime: 'image/jpeg', dimensions: { width: 4000, height: 3000 } })
  expect(rasterHeader(pngHeader(1080, 720))).toEqual({ mime: 'image/png', dimensions: { width: 1080, height: 720 } })
  expect(rasterHeader(webp)).toEqual({ mime: 'image/webp', dimensions: { width: 640, height: 480 } })
  expect(rasterHeader(heicHeader)).toEqual({ mime: 'image/heic' })
  expect(rasterHeader(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull()
})

it('超大尺寸不进入解码，HEIF 解码失败单独提示，合计字节和张数限额仍有效', async () => {
  const massive = new File([pngHeader(65535, 65535)], 'huge.png', { type: 'image/png' })
  const unsupported = new File([heicHeader], 'photo.heic', { type: 'image/heic' })
  const ordinary = new File([pngHeader(50, 50)], 'photo.png', { type: 'application/octet-stream' })
  const mime = (value: Blob | MediaSource) => value instanceof Blob ? value.type : ''
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(mime)
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.stubGlobal('Image', class {
    naturalWidth = 50
    naturalHeight = 50
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    set src(value: string) { queueMicrotask(() => { (value === 'image/heic' ? this.onerror : this.onload)?.() }) }
    removeAttribute() {}
  })
  vi.stubGlobal('FileReader', class {
    result: string | null = null
    onload: (() => void) | null = null
    async readAsDataURL(blob: Blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`
      this.onload?.()
    }
  })
  const result = await prepareBrowserImages([massive, unsupported, ordinary, ordinary], {
    maxCount: 3, maxBytes: 24, compression: 'low', signal: new AbortController().signal,
  })
  expect(result).toMatchObject({ images: [{ name: 'photo.png', mime: 'image/png' }], skipped: 1, heifUnsupported: 1, overLimit: 1 })
  expect(createUrl.mock.calls.map(([blob]) => mime(blob))).toEqual(['image/heic', 'image/png'])
  expect(revokeUrl.mock.calls.map(([url]) => url)).toEqual(['image/heic', 'image/png'])
})
