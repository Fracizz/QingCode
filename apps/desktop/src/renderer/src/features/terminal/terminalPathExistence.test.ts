import { expect, it, vi } from 'vitest'
import { createTerminalPathExistence } from './terminalPathExistence'

it('缓存文件探测结果，不存在的路径很快过期，并发探测复用请求', async () => {
  let clock = 0
  const stat = vi.fn(async (path: string) => {
    if (path.endsWith('.md')) return { kind: 'file' }
    if (path.endsWith('dir')) return { kind: 'dir' }
    throw new Error('not found')
  })
  const existence = createTerminalPathExistence(stat, () => clock)
  expect(existence.read('/a.md')).toBeUndefined()
  await Promise.all([existence.probe(['/a.md', '/a.md', '/dir', '/x.ts']), existence.probe(['/a.md'])])
  expect(stat).toHaveBeenCalledTimes(3)
  expect([existence.read('/a.md'), existence.read('/dir'), existence.read('/x.ts')]).toEqual([true, false, false])
  clock = 10_000
  expect(existence.read('/x.ts')).toBeUndefined()
  expect(existence.read('/a.md')).toBe(true)
  await existence.probe(['/a.md'])
  expect(stat).toHaveBeenCalledTimes(3)
})
