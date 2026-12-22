import { describe, expect, it } from 'vitest'
import type { GitFileStatus } from '@qn/protocol'
import { buildGitTree, flatRows, remainingFiles, treeRows, type GitListRow } from './gitTree'

const file = (path: string, origPath?: string): GitFileStatus =>
  ({ path, index: '.', worktree: 'M', conflict: false, ...(origPath ? { origPath } : {}) })
const outline = (rows: GitListRow[]): string[] =>
  rows.map((row) => `${'  '.repeat(row.depth)}${row.name}${row.kind === 'dir' ? '/' : ''}`)
const rowsOf = (paths: string[], collapsed: string[] = []) =>
  treeRows(buildGitTree(paths.map((path) => file(path))), (path) => collapsed.includes(path))

describe('目录分组', () => {
  it('合并单子目录链，目录在前，同级按名称自然排序', () => {
    expect(outline(rowsOf([
      'README.md',
      'apps/desktop/src/file10.ts',
      'apps/desktop/src/file2.ts',
      'apps/desktop/src/lib/中文 名.ts',
      'packages/a/index.ts',
      'packages/b/index.ts',
      'a.ts',
    ]))).toEqual([
      'apps/desktop/src/',
      '  lib/',
      '    中文 名.ts',
      '  file2.ts',
      '  file10.ts',
      'packages/',
      '  a/',
      '    index.ts',
      '  b/',
      '    index.ts',
      'a.ts',
      'README.md',
    ])
  })

  it('目录自身有文件时不与子目录合并', () => {
    expect(outline(rowsOf(['a/b/c.ts', 'a/d.ts']))).toEqual(['a/', '  b/', '    c.ts', '  d.ts'])
  })

  it('折叠的目录只留一行，合并链以最内层路径为键', () => {
    const rows = rowsOf(['a/b/c/1.ts', 'a/b/c/d/2.ts', 'z.ts'], ['a/b/c'])
    expect(rows).toEqual([
      { kind: 'dir', path: 'a/b/c', name: 'a/b/c', depth: 0, collapsed: true, fileCount: 2 },
      expect.objectContaining({ kind: 'file', name: 'z.ts', depth: 0 }),
    ])
  })

  it('反斜杠属于文件名，嵌套仓库按一个条目显示', () => {
    expect(outline(rowsOf(['dir/a\\b.ts', 'vendor/repo/']))).toEqual(['dir/', '  a\\b.ts', 'vendor/', '  repo/'])
    expect(rowsOf(['vendor/repo/'])[1]?.kind).toBe('file')
  })

  it('剩余文件数计入折叠目录里的文件', () => {
    const rows = rowsOf(['a/1.ts', 'a/2.ts', 'b/3.ts', 'b/4.ts', 'c.ts'], ['b'])
    expect(remainingFiles(rows, 2)).toBe(4)
    expect(remainingFiles(rows, rows.length)).toBe(0)
  })
})

it('平铺列表保留状态顺序，重命名显示原路径', () => {
  expect(flatRows([file('b/z.ts'), file('a/new.ts', 'a/old.ts')]).map(({ name }) => name))
    .toEqual(['b/z.ts', 'a/old.ts → a/new.ts'])
})
