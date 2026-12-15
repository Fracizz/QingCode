import { describe, expect, it } from 'vitest'
import type { GitFileStatus, GitStatusResult } from '@qn/protocol'
import { buildGitDecorations, decorationFor } from './gitDecorations'

const file = (path: string, xy: string, extra: Partial<GitFileStatus> = {}): GitFileStatus => ({
  path, index: xy[0]!, worktree: xy[1]!, conflict: false, ...extra,
})
const decorate = (files: GitFileStatus[], root = '/repo') => {
  const status: GitStatusResult = { root, branch: 'main', head: 'abc', ahead: 0, behind: 0, files }
  const decorations = buildGitDecorations(status)
  return (path: string) => {
    const found = decorationFor(decorations, path)
    return found && `${found.letter}:${found.tone}:${found.label}`
  }
}

describe('文件标识', () => {
  it('工作区状态优先于暂存区，未改动的文件没有标识', () => {
    const at = decorate([file('a', '.M'), file('b', 'A.'), file('c', '??'), file('d', 'AM'), file('e', '!!'),
      file('f', 'R.', { origPath: 'old' }), file('g', 'UU', { conflict: true })])
    expect(at('/repo/a')).toBe('M:warn:修改')
    expect(at('/repo/b')).toBe('A:ok:新增')
    expect(at('/repo/c')).toBe('?:ok:未跟踪')
    expect(at('/repo/d')).toBe('M:warn:修改')
    expect(at('/repo/e')).toBeUndefined()
    expect(at('/repo/f')).toBe('R:accent:重命名')
    expect(at('/repo/g')).toBe('U:danger:冲突')
    expect(at('/repo/other')).toBeUndefined()
    expect(decorationFor(null, '/repo/a')).toBeUndefined()
  })

  it('取消跟踪但仍在磁盘上的文件显示未跟踪，与记录顺序无关', () => {
    for (const files of [[file('a', 'D.'), file('a', '??')], [file('a', '??'), file('a', 'D.')]]) {
      expect(decorate(files)('/repo/a')).toBe('?:ok:未跟踪')
    }
  })

  it('子模块和嵌套仓库目录使用自身状态', () => {
    const at = decorate([file('sub', '.M'), file('nested/', '??')])
    expect(at('/repo/sub')).toBe('M:warn:修改')
    expect(at('/repo/nested')).toBe('?:ok:未跟踪')
  })
})

describe('目录汇总', () => {
  it('逐级取最高级别，与文件顺序无关', () => {
    const files = [file('a/b/new', '??'), file('a/b/c/clash', 'UU', { conflict: true }), file('a/d/edit', '.M'), file('x/new', '??')]
    for (const list of [files, [...files].reverse()]) {
      const at = decorate(list)
      expect(at('/repo/a')).toBe(':danger:包含冲突')
      expect(at('/repo/a/b')).toBe(':danger:包含冲突')
      expect(at('/repo/a/d')).toBe(':warn:包含更改')
      expect(at('/repo/x')).toBe(':ok:包含更改')
      expect(at('/repo/ab')).toBeUndefined()
    }
  })

  it('删除和重命名移走的文件体现在原目录，复制不影响来源目录', () => {
    const at = decorate([file('gone/a', '.D'), file('to/b', 'R.', { origPath: 'from/b' }), file('to/c', 'C.', { origPath: 'src/c' })])
    expect(at('/repo/gone/a')).toBeUndefined()
    expect(at('/repo/gone')).toBe(':warn:包含更改')
    expect(at('/repo/from')).toBe(':warn:包含更改')
    expect(at('/repo/src')).toBeUndefined()
  })
})

it('Windows 路径忽略大小写和分隔符，POSIX 区分大小写', () => {
  const win = decorate([file('Src/App.ts', '.M')], 'D:\\Code\\repo')
  expect(win('d:\\code\\repo\\src\\app.ts')).toBe('M:warn:修改')
  expect(win('D:/Code/repo/Src')).toBe(':warn:包含更改')
  expect(decorate([file('Src/App.ts', '.M')])('/repo/src/app.ts')).toBeUndefined()
})

it('仓库位于文件系统根目录时也能结束汇总', () => {
  expect(decorate([file('etc/hosts', '.M')], '/')('/etc')).toBe(':warn:包含更改')
  expect(decorate([file('a/b', '.M')], 'D:\\')('D:\\a')).toBe(':warn:包含更改')
})
