import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { fileRevision, HistoryMessageCache, type HistoryRevision } from './historyMessages'

const dirs: string[] = []

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempFile(name: string, text: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qn-history-'))
  dirs.push(dir)
  const file = path.join(dir, name)
  await writeFile(file, text)
  return file
}

describe('历史消息快照缓存', () => {
  it('默认缓存最近八个小会话，来回切换时各读一次整份历史', async () => {
    const cache = new HistoryMessageCache()
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const loads: string[] = []
    const read = (id: string) => cache.read(id, async () => ({ revision: id, bytes: 1024 * 1024 }), async () => {
      loads.push(id)
      return [id]
    })
    for (let pass = 0; pass < 3; pass++) {
      for (const id of ids) expect(await read(id)).toEqual([id])
    }
    expect(loads).toEqual(ids)
    await read('i')
    await read('b')
    await read('a')
    expect(loads).toEqual([...ids, 'i', 'a'])
  })

  it.each(['清理当前会话', '清理全部会话', '重新读取'])('%s后，迟到的旧请求不能写回缓存', async (action) => {
    const cache = new HistoryMessageCache()
    const probe = async () => ({ revision: 'unchanged', bytes: 10 })
    const old = await cache.read('a', probe, async () => {
      if (action === '重新读取') await cache.read('a', probe, async () => ['new'])
      else cache.clear(action === '清理全部会话' ? undefined : 'a')
      return ['old']
    })
    expect(old).toEqual(['old'])
    expect(await cache.read('a', probe, async () => ['new'])).toEqual(['new'])
  })

  it('内容版本不变时复用上一次读到的消息，变化后重新读取', async () => {
    const cache = new HistoryMessageCache()
    let reads = 0
    let revision: HistoryRevision | null = { revision: 'r1', bytes: 10 }
    const load = async () => {
      reads++
      return [reads]
    }
    const read = () => cache.read('thread', async () => revision, load)
    expect(await read()).toEqual([1])
    expect(await read()).toEqual([1])
    expect(reads).toBe(1)
    revision = { revision: 'r2', bytes: 10 }
    expect(await read()).toEqual([2])
    expect(await read()).toEqual([2])
    expect(reads).toBe(2)
  })

  it('读不到版本、读取期间内容变化、超出字节上限时都不缓存', async () => {
    const cache = new HistoryMessageCache()
    let reads = 0
    const load = async () => {
      reads++
      return [reads]
    }
    for (let i = 0; i < 2; i++) await cache.read('no-revision', async () => null, load)
    expect(reads).toBe(2)

    let during = 0
    const shifting = async () => ({ revision: `r${Math.floor(during++ / 1)}`, bytes: 10 })
    for (let i = 0; i < 2; i++) await cache.read('shifting', shifting, load)
    expect(reads).toBe(4)

    const huge = new HistoryMessageCache(2, 100)
    for (let i = 0; i < 2; i++) await huge.read('big', async () => ({ revision: 'r1', bytes: 101 }), load)
    expect(reads).toBe(6)
  })

  it('按容量和总字节淘汰最久未用的会话，清理后重新读取', async () => {
    const cache = new HistoryMessageCache(2, 1_000)
    const reads = new Map<string, number>()
    const load = (id: string) => async () => {
      reads.set(id, (reads.get(id) ?? 0) + 1)
      return [id]
    }
    const read = (id: string, bytes = 100) => cache.read(id, async () => ({ revision: id, bytes }), load(id))
    await read('a')
    await read('b')
    await read('a')
    expect(reads.get('a')).toBe(1)
    // 容量为 2，读入第三条会淘汰最久未用的 b。
    await read('c')
    await read('b')
    expect(reads.get('b')).toBe(2)
    expect(reads.get('a')).toBe(1)
    cache.clear('a')
    await read('a')
    expect(reads.get('a')).toBe(2)
    cache.clear()
    await read('a')
    expect(reads.get('a')).toBe(3)
  })

  it.each([undefined, 150])('总字节超预算时即使未超容量也要淘汰（自定义预算 %s）', async (budget) => {
    const cache = new HistoryMessageCache(4, budget)
    let reads = 0
    const load = async () => {
      reads++
      return [reads]
    }
    const half = (budget ?? 32 * 1024 * 1024) / 2
    const read = (id: string, bytes = half) => cache.read(id, async () => ({ revision: id, bytes }), load)
    expect(await read('a')).toEqual([1])
    expect(await read('b')).toEqual([2])
    expect(await read('a')).toEqual([1])
    expect(await read('c', 1)).toEqual([3])
    expect(await read('b')).toEqual([4])
  })

  it('同路径文件等长重写且保留修改时间时，状态变更仍使旧版本失效', async () => {
    const info = { isFile: () => true, dev: 1, ino: 1, size: 10, mtimeMs: 1, ctimeMs: 1 }
    const first = await fileRevision('session', async () => info)
    const changed = await fileRevision('session', async () => ({ ...info, ctimeMs: 2 }))
    expect(changed?.revision).not.toBe(first?.revision)
  })

  it('文件版本随大小与修改时间变化，缺少文件时为 null', async () => {
    const file = await tempFile('session.jsonl', 'one\n')
    const first = await fileRevision(file, stat)
    expect(first).toMatchObject({ bytes: 4 })
    expect(await fileRevision(file, stat)).toEqual(first)
    await writeFile(file, 'one\ntwo\n')
    const second = await fileRevision(file, stat)
    expect(second?.revision).not.toBe(first?.revision)
    expect(second?.bytes).toBe(8)
    expect(await fileRevision(undefined, stat)).toBeNull()
    expect(await fileRevision(path.join(path.dirname(file), 'missing.jsonl'), stat)).toBeNull()
    expect(await fileRevision(path.dirname(file), stat)).toBeNull()
  })
})
