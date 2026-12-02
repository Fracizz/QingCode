import { IMAGE_BYTES, MAX_IMAGES, type DraftImage } from './composerLogic'
import type { ImageCompression } from './mobilePreferences'

const MAX_SOURCE_BYTES = 64 * 1024 * 1024
const MAX_HEADER_BYTES = 1024 * 1024
const MAX_SOURCE_PIXELS = 64_000_000
const MAX_SOURCE_EDGE = 32_768
const FALLBACK_EDGES = [1080, 720, 480]
const PRESETS = {
  high: { edge: 1080, qualities: [0.64, 0.48, 0.36], keepOriginal: false },
  medium: { edge: 1600, qualities: [0.82, 0.64, 0.48], keepOriginal: false },
  low: { edge: 2048, qualities: [0.90, 0.82, 0.64, 0.48], keepOriginal: true },
} satisfies Record<ImageCompression, { edge: number; qualities: number[]; keepOriginal: boolean }>

type Dimensions = { width: number; height: number }
type ImageMime = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | 'image/heic' | 'image/avif'
type RasterHeader = { mime: ImageMime; dimensions?: Dimensions }
type ImageSelection = { maxCount: number; maxBytes: number; compression: ImageCompression; signal: AbortSignal }

const ascii = (data: Uint8Array, offset: number, length: number) =>
  String.fromCharCode(...data.subarray(offset, offset + length))

function jpegDimensions(bytes: Uint8Array, view: DataView): Dimensions | undefined {
  // JPEG 的 SOF 可能位于 EXIF 等元数据之后。按段长跳过元数据，避免把其中的字节误认为尺寸。
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return undefined
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return undefined
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > bytes.length) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) }
    }
    offset += length
  }
}

/** 先通过文件头识别常见栅格图像，避免错标 MIME 及小文件声明超大尺寸。 */
export function rasterHeader(bytes: Uint8Array): RasterHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && ascii(bytes, 12, 4) === 'IHDR') {
    return { mime: 'image/png', dimensions: { width: view.getUint32(16), height: view.getUint32(20) } }
  }
  const gif = ascii(bytes, 0, 6)
  if (bytes.length >= 10 && (gif === 'GIF87a' || gif === 'GIF89a')) {
    return { mime: 'image/gif', dimensions: { width: view.getUint16(6, true), height: view.getUint16(8, true) } }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', dimensions: jpegDimensions(bytes, view) }
  }
  if (bytes.length >= 20 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const chunk = ascii(bytes, 12, 4)
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (view.getUint16(24, true) | (bytes[26]! << 16))
      const height = 1 + (view.getUint16(27, true) | (bytes[29]! << 16))
      return { mime: 'image/webp', dimensions: { width, height } }
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const size = view.getUint32(21, true)
      return { mime: 'image/webp', dimensions: { width: 1 + (size & 0x3fff), height: 1 + ((size >>> 14) & 0x3fff) } }
    }
    if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      return { mime: 'image/webp', dimensions: { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff } }
    }
    return null
  }
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    const end = Math.min(view.getUint32(0), bytes.length, 256)
    const brands = [ascii(bytes, 8, 4)]
    for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, 4))
    if (brands.some((brand) => brand === 'avif' || brand === 'avis')) return { mime: 'image/avif' }
    if (brands.some((brand) => /^(?:hei[cxms]|hev[cxms]|mif1|msf1)$/.test(brand))) return { mime: 'image/heic' }
  }
  return null
}

function validDimensions({ width, height }: Dimensions): boolean {
  return width > 0 && height > 0 && Math.max(width, height) <= MAX_SOURCE_EDGE && width * height <= MAX_SOURCE_PIXELS
}

function loadImage(image: HTMLImageElement, src: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    function finish(loaded: boolean) {
      image.onload = image.onerror = null
      signal.removeEventListener('abort', onAbort)
      resolve(loaded)
    }
    const onAbort = () => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    image.onload = () => finish(true)
    image.onerror = () => finish(false)
    image.src = src
  })
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

async function compressImage(
  image: HTMLImageElement, limit: number, preset: typeof PRESETS[ImageCompression], signal: AbortSignal,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) return null
  const longest = Math.max(image.naturalWidth, image.naturalHeight)
  let previous = Number.POSITIVE_INFINITY
  try {
    for (const maxEdge of [preset.edge, ...FALLBACK_EDGES]) {
      const edge = Math.min(longest, maxEdge)
      if (edge >= previous) continue
      previous = edge
      canvas.width = Math.max(1, Math.round(image.naturalWidth * edge / longest))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * edge / longest))
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      for (const quality of preset.qualities) {
        if (signal.aborted) return null
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))
        if (blob?.type === 'image/jpeg' && blob.size > 0 && blob.size <= limit) return blob
      }
    }
    return null
  } finally {
    // Safari 会保留画布像素缓冲，归零使连续处理大图时能及时释放。
    canvas.width = canvas.height = 0
  }
}

async function preparePhoto(
  file: File, limit: number, preset: typeof PRESETS[ImageCompression], signal: AbortSignal,
): Promise<Blob | 'heifUnsupported' | null> {
  if (file.size <= 0 || file.size > MAX_SOURCE_BYTES || limit <= 0) return null
  const header = rasterHeader(new Uint8Array(await file.slice(0, MAX_HEADER_BYTES).arrayBuffer()))
  if (signal.aborted || !header || (header.dimensions && !validDimensions(header.dimensions))) return null
  // iPhone 相册可能返回与 MIME 不一致的已转换照片，使用文件头识别出的实际格式。
  const source = file.type === header.mime ? file : file.slice(0, file.size, header.mime)
  const url = URL.createObjectURL(source)
  const image = new Image()
  try {
    if (!await loadImage(image, url, signal)) return header.mime === 'image/heic' ? 'heifUnsupported' : null
    if (!validDimensions({ width: image.naturalWidth, height: image.naturalHeight })) return null
    const fits = Math.max(image.naturalWidth, image.naturalHeight) <= preset.edge
    const original = source.size <= limit && header.mime !== 'image/heic' && header.mime !== 'image/avif' ? source : null
    if (original && (header.mime === 'image/gif' || (preset.keepOriginal && fits))) return original
    const compressed = await compressImage(image, limit, preset, signal)
    // 小图重新编码可能更大，同档位尺寸内保留较小的原图。
    if (original && fits && (!compressed || original.size <= compressed.size)) return original
    return compressed
  } finally {
    image.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
}

export async function prepareBrowserImages(files: ArrayLike<File>, { maxCount, maxBytes, compression, signal }: ImageSelection) {
  let remaining = Math.max(0, Math.min(maxBytes, IMAGE_BYTES))
  const count = Math.max(0, Math.min(files.length, maxCount, MAX_IMAGES))
  const images: DraftImage[] = []
  let heifUnsupported = 0
  for (let index = 0; index < count && !signal.aborted; index++) {
    const file = files[index]!
    try {
      // 平分剩余空间，避免首张图占满一条消息的图片额度。
      const photo = await preparePhoto(file, Math.floor(remaining / (count - index)), PRESETS[compression], signal)
      if (photo === 'heifUnsupported') {
        heifUnsupported++
      } else if (photo && !signal.aborted) {
        const extension = photo.type === 'image/jpeg' ? 'jpg' : photo.type.slice('image/'.length)
        const originalName = file.name.replace(/[\u0000-\u001f\u007f\\/\[\]]/g, '_').trim()
        const name = originalName && photo.type === 'image/jpeg' && !/\.jpe?g$/i.test(originalName)
          ? `${originalName.replace(/\.[^.]+$/, '')}.jpg` : originalName || `image-${index + 1}.${extension}`
        const dataUrl = await readAsDataUrl(photo)
        remaining -= photo.size
        images.push({ name, mime: photo.type, dataUrl })
      }
    } catch {
      // 单张无效时仍保留其余已处理的图片。
    }
  }
  return { images, heifUnsupported, skipped: count - images.length - heifUnsupported, overLimit: files.length - count }
}
