import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINARY_CHUNK_BYTES, BinaryFileChunk, PROJECT_CHUNK_BYTES } from '@qn/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readProjectFile } from '../../../../packages/server/src/workspace/fs/projectFiles'
import { downloadFile } from './download'

let dir: string
let destination: string
const name = '远程 文件.png'
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qn-transfer-test-'))
  destination = join(dir, 'local.png')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it.each([
  [0, 1],
  [620_123, 2],
  [2_650_123, 8],
])('原样下载 %i 字节，限制并行分块并报告写入进度', async (size, expectedPeak) => {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = i % 251
  await writeFile(join(dir, name), bytes)
  let pendingReads = 0
  let peakReads = 0
  const progress: number[] = []
  await downloadFile(destination, async (offset, length, version) => {
    pendingReads++
    peakReads = Math.max(peakReads, pendingReads)
    try {
      return await readProjectFile({ root: dir, path: name, offset, length, version })
    } finally {
      pendingReads--
    }
  }, ({ written, total }) => {
    expect(total).toBe(size)
    progress.push(written)
  })
  expect((await readFile(destination)).equals(bytes)).toBe(true)
  expect(peakReads).toBe(expectedPeak)
  expect(progress.at(-1)).toBe(size)
  expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b))
})

it('远端文件在分块间变化时保留原目标并清理临时文件', async () => {
  await writeFile(join(dir, name), Buffer.alloc(300_000))
  await writeFile(destination, '保留旧文件')
  await expect(downloadFile(destination, async (offset, length, version) => {
    if (offset > 0) await writeFile(join(dir, name), '新内容')
    return readProjectFile({ root: dir, path: name, offset, length, version })
  })).rejects.toThrow()
  expect(await readFile(destination, 'utf8')).toBe('保留旧文件')
  expect((await readdir(dir)).sort()).toEqual([name, 'local.png'].sort())
})

it('二进制预读窗口在慢分块返回前补位，并按文件顺序写入', async () => {
  const bytes = Buffer.alloc(PROJECT_CHUNK_BYTES + 5 * BINARY_CHUNK_BYTES + 7)
  let release!: () => void
  const slow = new Promise<void>((resolve) => { release = resolve })
  let index = 0
  const progress: number[] = []
  await downloadFile(destination, async (offset, length, version) => {
    const part = index++
    expect(length).toBe(part ? BINARY_CHUNK_BYTES : PROJECT_CHUNK_BYTES)
    expect(version).toBe(part ? 'v1' : undefined)
    const content = bytes.subarray(offset, offset + length).fill(part)
    if (part === 2) await slow
    if (part === 5) {
      release()
      expect(progress).toEqual([PROJECT_CHUNK_BYTES])
    }
    return new BinaryFileChunk(content, bytes.length, 'v1')
  }, ({ written }) => progress.push(written))
  expect(index).toBe(7)
  expect(progress.at(-1)).toBe(bytes.length)
  expect((await readFile(destination)).equals(bytes)).toBe(true)
})

it('二进制预读失败或分块不全时不覆盖已有文件，清理临时目录', async () => {
  await writeFile(destination, '原文件')
  const size = PROJECT_CHUNK_BYTES + BINARY_CHUNK_BYTES * 2
  await expect(downloadFile(destination, async (offset, length) => {
    if (offset > PROJECT_CHUNK_BYTES) throw new Error('后续分块失败')
    const content = new Uint8Array(offset ? length - 1 : length)
    return new BinaryFileChunk(content, size, 'v1')
  })).rejects.toThrow('下载数据不完整')
  expect(await readFile(destination, 'utf8')).toBe('原文件')
  expect(await readdir(dir)).toEqual(['local.png'])
})
