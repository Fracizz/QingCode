// QR 的字节模式与 L 纠错参数，按能容纳配对链接的版本升序排列。
const versions = [
  { version: 1, centers: [], ecc: 7, groups: [[1, 19]] },
  { version: 2, centers: [6, 18], ecc: 10, groups: [[1, 34]] },
  { version: 3, centers: [6, 22], ecc: 15, groups: [[1, 55]] },
  { version: 4, centers: [6, 26], ecc: 20, groups: [[1, 80]] },
  { version: 5, centers: [6, 30], ecc: 26, groups: [[1, 108]] },
  { version: 6, centers: [6, 34], ecc: 18, groups: [[2, 68]] },
  { version: 7, centers: [6, 22, 38], ecc: 20, groups: [[2, 78]] },
  { version: 8, centers: [6, 24, 42], ecc: 24, groups: [[2, 97]] },
  { version: 9, centers: [6, 26, 46], ecc: 30, groups: [[2, 116]] },
  { version: 10, centers: [6, 28, 50], ecc: 18, groups: [[2, 68], [2, 69]] },
  { version: 11, centers: [6, 30, 54], ecc: 20, groups: [[4, 81]] },
  { version: 12, centers: [6, 32, 58], ecc: 24, groups: [[2, 92], [2, 93]] },
  { version: 13, centers: [6, 34, 62], ecc: 26, groups: [[4, 107]] },
  { version: 14, centers: [6, 26, 46, 66], ecc: 30, groups: [[3, 115], [1, 116]] },
  { version: 15, centers: [6, 26, 48, 70], ecc: 22, groups: [[5, 87], [1, 88]] },
  { version: 16, centers: [6, 26, 50, 74], ecc: 24, groups: [[5, 98], [1, 99]] },
  { version: 17, centers: [6, 30, 54, 78], ecc: 28, groups: [[1, 107], [5, 108]] },
] as const

type QrVersion = (typeof versions)[number]
const capacity = (config: QrVersion) => config.groups.reduce((total, [count, length]) => total + count * length, 0)

function multiply(a: number, b: number): number {
  let value = 0
  for (let bit = 7; bit >= 0; bit--) {
    value = (value << 1) ^ ((value >>> 7) * 0x11d)
    value ^= a * ((b >>> bit) & 1)
  }
  return value
}

function correction(block: number[], divisor: number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0)
  for (const byte of block) {
    const leading = byte ^ result.shift()!
    result.push(0)
    for (let i = 0; i < result.length; i++) result[i] = result[i]! ^ multiply(divisor[i]!, leading)
  }
  return result
}

function codewords(bytes: Uint8Array, config: QrVersion): number[] {
  const available = capacity(config)
  const bits: number[] = []
  const put = (value: number, width: number) => {
    for (let bit = width - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1)
  }
  put(4, 4)
  put(bytes.length, config.version < 10 ? 8 : 16)
  for (const byte of bytes) put(byte, 8)
  put(0, Math.min(4, 8 * available - bits.length))
  while (bits.length % 8) bits.push(0)
  const data: number[] = []
  for (let at = 0; at < bits.length; at += 8) {
    data.push(bits.slice(at, at + 8).reduce((value, bit) => (value << 1) | bit, 0))
  }
  for (let pad = 0; data.length < available; pad++) data.push(pad % 2 === 0 ? 0xec : 0x11)

  const divisor = new Array<number>(config.ecc).fill(0)
  divisor[divisor.length - 1] = 1
  let root = 1
  for (let exponent = 0; exponent < config.ecc; exponent++) {
    for (let index = 0; index < divisor.length; index++) {
      divisor[index] = multiply(divisor[index]!, root) ^ (divisor[index + 1] ?? 0)
    }
    root = multiply(root, 2)
  }
  const blocks: number[][] = []
  let offset = 0
  for (const [count, length] of config.groups) {
    for (let block = 0; block < count; block++) {
      blocks.push(data.slice(offset, offset + length))
      offset += length
    }
  }
  const parity = blocks.map((block) => correction(block, divisor))
  const interleaved: number[] = []
  for (const group of [blocks, parity]) {
    for (let i = 0; i < Math.max(...group.map((block) => block.length)); i++) {
      for (const block of group) {
        const byte = block[i]
        if (byte !== undefined) interleaved.push(byte)
      }
    }
  }
  return interleaved
}

function qrLayout(config: QrVersion): Int8Array[] {
  const size = 17 + config.version * 4
  const modules = Array.from({ length: size }, () => new Int8Array(size).fill(-1))
  const mark = (x: number, y: number, dark: boolean) => {
    const row = modules[y]
    if (row && x >= 0 && x < size) row[x] = Number(dark)
  }

  for (let at = 0; at < size; at++) {
    mark(at, 6, at % 2 === 0)
    mark(6, at, at % 2 === 0)
  }
  for (const [x, y] of [[3, 3], [3, size - 4], [size - 4, 3]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy))
        mark(x + dx, y + dy, distance !== 2 && distance !== 4)
      }
    }
  }
  for (const x of config.centers) {
    for (const y of config.centers) {
      if ((x === 6 || y === 6) && (x === y || x === size - 7 || y === size - 7)) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) mark(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }
  if (config.version >= 7) {
    let remainder: number = config.version
    for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25)
    const version = (config.version << 12) | remainder
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3
      const y = Math.floor(i / 3)
      const dark = Boolean((version >>> i) & 1)
      mark(x, y, dark)
      mark(y, x, dark)
    }
  }

  // 固定使用掩膜 0；格式字由 L 纠错级和掩膜编号确定。
  const format = (bit: number) => Boolean((0x77c4 >>> bit) & 1)
  for (let i = 0; i <= 5; i++) mark(8, i, format(i))
  mark(8, 7, format(6))
  mark(8, 8, format(7))
  mark(7, 8, format(8))
  for (let i = 9; i < 15; i++) mark(14 - i, 8, format(i))
  for (let i = 0; i < 8; i++) mark(size - 1 - i, 8, format(i))
  for (let i = 8; i < 15; i++) mark(8, size - 15 + i, format(i))
  mark(8, size - 8, true)

  return modules
}

function visitQrData(modules: readonly Int8Array[], visit: (x: number, y: number, index: number) => void): void {
  const size = modules.length
  let index = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let offset = 0; offset < size; offset++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - offset : offset
      for (let side = 0; side < 2; side++) {
        const x = right - side
        if (modules[y]?.[x] !== -1) continue
        visit(x, y, index)
        index += 1
      }
    }
  }
}

export function encodeWebQr(text: string): string[] | null {
  const bytes = new TextEncoder().encode(text)
  const config = versions.find((candidate) => bytes.length + (candidate.version < 10 ? 2 : 3) <= capacity(candidate))
  if (!config) return null
  const modules = qrLayout(config)
  const data = codewords(bytes, config)
  visitQrData(modules, (x, y, index) => {
    const bit = ((data[index >>> 3] ?? 0) >>> (7 - index % 8)) & 1
    modules[y]![x] = bit ^ Number((x + y) % 2 === 0)
  })
  return modules.map((row) => row.join(''))
}

const powersOfTwo = new Uint8Array(255)
for (let i = 0, value = 1; i < powersOfTwo.length; i += 1, value = multiply(value, 2)) powersOfTwo[i] = value

const power = (exponent: number) => powersOfTwo[(exponent % 255 + 255) % 255]!
const inverse = (value: number) => power(-powersOfTwo.indexOf(value))

function syndrome(block: Uint8Array, ecc: number): number[] {
  return Array.from({ length: ecc }, (_, i) => block.reduce((value, byte) => multiply(value, power(i)) ^ byte, 0))
}

function errorMagnitudes(locations: number[], errors: number[]): number[] | null {
  const count = locations.length
  const rows = locations.map((_, i) => [...locations.map((location) => power(i * location)), errors[i]!])
  for (let column = 0; column < count; column += 1) {
    const pivot = rows.findIndex((row, i) => i >= column && row[column] !== 0)
    if (pivot === -1) return null
    const row = rows[pivot]!
    rows[pivot] = rows[column]!
    const reciprocal = inverse(row[column]!)
    const normalized = row.map((value) => multiply(value, reciprocal))
    rows[column] = normalized
    for (let i = 0; i < count; i += 1) {
      if (i === column || rows[i]![column] === 0) continue
      const other = rows[i]!
      const scale = other[column]!
      rows[i] = other.map((value, j) => value ^ multiply(scale, normalized[j]!))
    }
  }
  return rows.map((row) => row[count]!)
}

function correctQrBlock(block: Uint8Array, ecc: number): boolean {
  const errors = syndrome(block, ecc)
  if (errors.every((value) => value === 0)) return true

  // 用 Berlekamp–Massey 求误码位置多项式，再在有限域解出各字节的误码量。
  const locator = new Array<number>(ecc + 1).fill(0)
  locator[0] = 1
  let previous = [1]
  let degree = 0
  let shift = 1
  let lastDelta = 1
  for (let i = 0; i < ecc; i += 1) {
    let delta = errors[i]!
    for (let j = 1; j <= degree; j += 1) delta ^= multiply(locator[j] ?? 0, errors[i - j] ?? 0)
    if (delta === 0) {
      shift += 1
      continue
    }
    const before = locator.slice(0, degree + 1)
    const scale = multiply(delta, inverse(lastDelta))
    for (let j = 0; j < previous.length; j += 1) {
      const index = j + shift
      locator[index] = (locator[index] ?? 0) ^ multiply(scale, previous[j]!)
    }
    if (2 * degree <= i) {
      degree = i + 1 - degree
      previous = before
      lastDelta = delta
      shift = 1
    } else shift += 1
  }
  if (degree === 0 || degree * 2 > ecc) return false
  const polynomial = locator.slice(0, degree + 1)
  const positions: number[] = []
  for (let i = 0; i < block.length; i += 1) {
    const root = power(-i)
    if (polynomial.reduceRight((value, coefficient) => multiply(value, root) ^ coefficient, 0) === 0) positions.push(i)
  }
  if (positions.length !== degree) return false
  const magnitudes = errorMagnitudes(positions, errors)
  if (!magnitudes) return false
  for (let i = 0; i < positions.length; i += 1) {
    const index = block.length - 1 - positions[i]!
    block[index] = block[index]! ^ magnitudes[i]!
  }
  return syndrome(block, ecc).every((value) => value === 0)
}

/** 只解析 QingCode 生成的二维码格式。浏览器自带扫描器可识别其他格式。 */
export function decodeWebQr(size: number, sample: (x: number, y: number) => boolean): string | null {
  const config = versions.find(({ version }) => 17 + version * 4 === size)
  if (!config) return null
  const layout = qrLayout(config)
  let mismatches = 0
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const expected = layout[y]![x]!
      if (expected !== -1 && Number(sample(x, y)) !== expected && ++mismatches > size) return null
    }
  }
  const lengths = config.groups.flatMap(([count, length]) => Array.from({ length: count }, () => length))
  const blocks = lengths.map((length) => new Uint8Array(length + config.ecc))
  const bytes = new Uint8Array(capacity(config) + blocks.length * config.ecc)
  visitQrData(layout, (x, y, bit) => {
    const index = bit >>> 3
    if (index < bytes.length && sample(x, y) !== ((x + y) % 2 === 0)) bytes[index] = bytes[index]! | (1 << (7 - bit % 8))
  })
  let index = 0
  for (let i = 0; i < Math.max(...lengths); i += 1) {
    blocks.forEach((block, at) => { if (i < lengths[at]!) block[i] = bytes[index++]! })
  }
  for (let i = 0; i < config.ecc; i += 1) {
    blocks.forEach((block, at) => { block[lengths[at]! + i] = bytes[index++]! })
  }
  const message = new Uint8Array(capacity(config))
  let offset = 0
  for (const [at, block] of blocks.entries()) {
    if (!correctQrBlock(block, config.ecc)) return null
    message.set(block.subarray(0, lengths[at]!), offset)
    offset += lengths[at]!
  }
  const readBits = (offset: number, length: number): number => {
    let value = 0
    for (let bit = offset; bit < offset + length; bit += 1) value = (value << 1) | ((message[bit >>> 3]! >>> (7 - bit % 8)) & 1)
    return value
  }
  if (readBits(0, 4) !== 4) return null
  const lengthBits = config.version < 10 ? 8 : 16
  const length = readBits(4, lengthBits)
  if (length > message.length - (config.version < 10 ? 2 : 3)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from({ length }, (_, i) => readBits(4 + lengthBits + i * 8, 8)))
  } catch {
    return null
  }
}
