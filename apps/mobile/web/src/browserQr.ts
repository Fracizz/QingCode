import { decodeWebQr } from '@qn/codex-client'

type Point = { x: number; y: number }
type Finder = Point & { module: number; count: number }
type DarkPixel = (x: number, y: number) => boolean
type Image = Pick<ImageData, 'data' | 'height' | 'width'>
type WebBarcodeDetector = new (options: { formats: string[] }) => { detect(image: Blob | HTMLCanvasElement): Promise<Array<{ rawValue: string }>> }

function finderModule(runs: readonly number[]): number {
  const unit = runs.reduce((sum, length) => sum + length, 0) / 7
  if (unit < 1.5) return 0
  return runs.every((length, i) => Math.abs(length / unit - (i === 2 ? 3 : 1)) <= (i === 2 ? 1.25 : 0.7)) ? unit : 0
}

function verticalFinder(dark: DarkPixel, x: number, y: number, height: number, horizontal: number): Finder | null {
  if (!dark(x, y)) return null
  let top = y - 1
  let bottom = y + 1
  while (top >= 0 && dark(x, top)) top -= 1
  while (bottom < height && dark(x, bottom)) bottom += 1
  const center = (top + bottom) / 2
  const middle = bottom - top - 1
  const up = top
  const down = bottom
  while (top >= 0 && !dark(x, top)) top -= 1
  while (bottom < height && !dark(x, bottom)) bottom += 1
  const whiteAbove = up - top
  const whiteBelow = bottom - down
  const innerTop = top
  const innerBottom = bottom
  while (top >= 0 && dark(x, top)) top -= 1
  while (bottom < height && dark(x, bottom)) bottom += 1
  const module = finderModule([innerTop - top, whiteAbove, middle, whiteBelow, bottom - innerBottom])
  if (!module || Math.abs(module / horizontal - 1) > 0.5) return null
  return { x, y: center, module: (module + horizontal) / 2, count: 1 }
}

function locateFinders(dark: DarkPixel, width: number, height: number): Finder[] {
  const groups: Finder[] = []
  for (let y = 0; y < height; y += 1) {
    const runs: number[] = []
    let color = dark(0, y)
    let start = 0
    for (let x = 1; x < width; x += 1) {
      const pixel = dark(x, y)
      if (pixel === color) continue
      runs.push(x - start)
      if (runs.length > 5) runs.shift()
      start = x
      color = pixel
      if (pixel || runs.length < 5) continue
      const module = finderModule(runs)
      if (!module) continue
      const center = Math.round(x - runs[4]! - runs[3]! - (runs[2]! + 1) / 2)
      const finder = verticalFinder(dark, center, y, height, module)
      if (!finder) continue
      const previous = groups.find(({ x, y }) => Math.hypot(x - finder.x, y - finder.y) < finder.module * 1.5)
      if (previous) {
        previous.count += 1
        previous.x += (finder.x - previous.x) / previous.count
        previous.y += (finder.y - previous.y) / previous.count
        previous.module += (finder.module - previous.module) / previous.count
      } else if (groups.length < 160) groups.push(finder)
    }
  }
  return groups.filter((finder) => finder.count >= 2).sort((a, b) => b.count - a.count).slice(0, 12)
}

function threshold({ data, width, height }: Image): DarkPixel {
  const intensity = new Uint8Array(width * height)
  const histogram = new Uint32Array(256)
  let total = 0
  for (let i = 0; i < intensity.length; i += 1) {
    const offset = i * 4
    const gray = data[offset + 3]! < 128 ? 255 : (77 * data[offset]! + 150 * data[offset + 1]! + 29 * data[offset + 2]!) >>> 8
    intensity[i] = gray
    histogram[gray] = histogram[gray]! + 1
    total += gray
  }
  let count = 0
  let sum = 0
  let cutoff = 0
  let best = 0
  for (let i = 0; i < 255; i += 1) {
    const remainder = intensity.length - (count += histogram[i]!)
    sum += histogram[i]! * i
    if (!count || !remainder) continue
    const score = count * remainder * (sum / count - (total - sum) / remainder) ** 2
    if (score > best) { best = score; cutoff = i }
  }
  return (x, y) => x >= 0 && y >= 0 && x < width && y < height && intensity[y * width + x]! <= cutoff
}

type Corners = { top: Finder; right: Finder; bottom: Finder; estimate: number; score: number }

function locateCorners(finders: Finder[]): Corners[] {
  const candidates: Corners[] = []
  for (const top of finders) {
    for (const [i, right] of finders.entries()) {
      if (right === top) continue
      for (const bottom of finders.slice(i + 1)) {
        if (bottom === top) continue
        const ux = right.x - top.x
        const uy = right.y - top.y
        const vx = bottom.x - top.x
        const vy = bottom.y - top.y
        const u = Math.hypot(ux, uy)
        const v = Math.hypot(vx, vy)
        const distortion = Math.abs(u - v) / Math.max(u, v)
        const skew = Math.abs(ux * vx + uy * vy) / (u * v)
        if (distortion > 0.3 || skew > 0.28) continue
        const module = (top.module + right.module + bottom.module) / 3 * Math.max(Math.abs(ux / u), Math.abs(uy / u))
        const estimate = ((u + v) / (2 * module) - 10) / 4
        if (estimate < 0 || estimate > 19) continue
        const score = skew + distortion - Math.min(top.count, right.count, bottom.count) / 100
        const swap = ux * vy < uy * vx
        candidates.push({ top, right: swap ? bottom : right, bottom: swap ? right : bottom, estimate, score })
      }
    }
  }
  return candidates.sort((a, b) => a.score - b.score).slice(0, 6)
}

function sampleQr(dark: DarkPixel, size: number, { top, right, bottom }: Corners): string | null {
  const span = size - 7
  const ux = (right.x - top.x) / span
  const uy = (right.y - top.y) / span
  const vx = (bottom.x - top.x) / span
  const vy = (bottom.y - top.y) / span
  const at = (u: number, v: number) => dark(Math.round(top.x + u * ux + v * vx), Math.round(top.y + u * uy + v * vy))
  const straight = decodeWebQr(size, (x, y) => at(x - 3, y - 3))
  if (straight !== null || size === 21) return straight

  // 找到右下角的对齐图形后，以四个定位点校正从斜角拍摄的透视形变。
  const center = size - 10
  let best: { u: number; v: number; score: number } | null = null
  const radius = Math.min(8, Math.max(4, Math.round(span / 8)))
  for (let u = -radius; u <= radius; u += 0.5) {
    for (let v = -radius; v <= radius; v += 0.5) {
      let matches = 0
      for (let dx = -2; dx <= 2; dx += 1) {
        for (let dy = -2; dy <= 2; dy += 1) {
          if (at(center + u + dx, center + v + dy) === (Math.max(Math.abs(dx), Math.abs(dy)) !== 1)) matches += 1
        }
      }
      const score = matches - 0.04 * (u * u + v * v)
      if (matches >= 22 && (!best || score > best.score)) best = { u, v, score }
    }
  }
  if (!best) return null
  const a = (center + best.u) / span
  const b = (center + best.v) / span
  const c = center / span
  const d = 1 - a - b
  if (Math.abs(d) < 0.25) return null
  const g = ((a - c) + a * (a + b - 2 * c) / d) / c
  const h = ((b - c) + b * (a + b - 2 * c) / d) / c
  return decodeWebQr(size, (x, y) => {
    const p = (x - 3) / span
    const q = (y - 3) / span
    const scale = 1 + g * p + h * q
    return at((1 + g) * (x - 3) / scale, (1 + h) * (y - 3) / scale)
  })
}

export function scanWebQr(image: Image): string | null {
  if (image.width < 21 || image.height < 21 || image.width * image.height > 1_440_000) return null
  const dark = threshold(image)
  for (const corners of locateCorners(locateFinders(dark, image.width, image.height))) {
    const center = Math.max(1, Math.min(17, Math.round(corners.estimate)))
    for (const version of [center, center - 1, center + 1, center - 2, center + 2]) {
      if (version < 1 || version > 17) continue
      const result = sampleQr(dark, 17 + version * 4, corners)
      if (result !== null) return result
    }
  }
  return null
}

/** 逐帧识别画面中央的正方形区域；系统识别器较慢且可能不可用，只在后台辅助，结果留给下一帧返回。 */
export function createFrameScanner(accepts: (value: string) => boolean): (video: HTMLVideoElement) => string | null {
  const Detector = (window as Window & { BarcodeDetector?: WebBarcodeDetector }).BarcodeDetector
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  let detecting = false
  let detected: string | null = null
  let frame = 0
  return (video) => {
    if (detected !== null) return detected
    const side = Math.min(video.videoWidth, video.videoHeight)
    if (!context || side === 0) return null
    // 交替使用两种尺寸：大图看清密集的码，小图抹平拍屏幕时的摩尔纹。
    const size = Math.min(side, frame++ % 2 ? 480 : 800)
    canvas.width = size
    canvas.height = size
    context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size)
    if (Detector && !detecting) {
      detecting = true
      void Promise.resolve().then(() => new Detector({ formats: ['qr_code'] }).detect(canvas))
        .then((codes) => { detected = codes.find(({ rawValue }) => accepts(rawValue))?.rawValue ?? null })
        .catch(() => {})
        .finally(() => { detecting = false })
    }
    return scanWebQr(context.getImageData(0, 0, size, size))
  }
}

export async function readWebQrFile(file: File, accepts: (value: string) => boolean): Promise<string | null> {
  if (file.size === 0 || file.size > 32 * 1024 * 1024) return null
  const detector = (window as Window & { BarcodeDetector?: WebBarcodeDetector }).BarcodeDetector
  if (detector) {
    const codes = await Promise.resolve().then(() => new detector({ formats: ['qr_code'] }).detect(file)).catch(() => [])
    const match = codes.find(({ rawValue }) => accepts(rawValue))
    if (match) return match.rawValue
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new window.Image()
    image.src = url
    await image.decode()
    if (image.naturalWidth * image.naturalHeight > 60_000_000) return null
    const ratio = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(image.naturalWidth * ratio)
    canvas.height = Math.round(image.naturalHeight * ratio)
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return null
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const value = scanWebQr(context.getImageData(0, 0, canvas.width, canvas.height))
    return value !== null && accepts(value) ? value : null
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}
