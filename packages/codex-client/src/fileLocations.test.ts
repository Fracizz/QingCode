import { expect, it } from 'vitest'
import { expandHomePath, parseFileHref } from './fileLocations'

it('主目录链接展开后再折叠父目录，分隔符取自目标机', () => {
  const location = parseFileHref('~/../shared/a%20b.md#L12C3', 'D:\\repo')!
  expect(location).toMatchObject({ line: 12, column: 3 })
  expect(expandHomePath(location.path, { path: '/home/alice' })).toBe('/home/shared/a b.md')
  expect(expandHomePath('~\\.codex\\AGENTS.md', { path: '/root' })).toBe('/root/.codex/AGENTS.md')
  expect(expandHomePath('~/notes/a.md', { path: 'C:\\Users\\Alice' })).toBe('C:\\Users\\Alice\\notes\\a.md')
})

it('主目录不可用时不猜测路径，普通文件名中的 ~ 保持原意', () => {
  expect(expandHomePath('~/a.md', null)).toBeNull()
  expect(expandHomePath('~/a.md', { path: 'relative' })).toBeNull()
  expect(parseFileHref('~draft/a.md', '/work')).toEqual({ path: '/work/~draft/a.md' })
})
