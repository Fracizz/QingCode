import { describe, expect, it, vi } from 'vitest'
import type { Project } from '../../../shared/backendApi'
import { commonParentPath, isBroadGroupPath, projectGroupDraft, scanProjectRepos, splitProjectGroups } from './projectGroups'

vi.mock('../features/workspace/serverCall', () => ({
  serverCall: vi.fn(async (_targetId: string, _method: string, params: { path: string }) => {
    if (params.path === '/old') throw new Error('method_not_found')
    return { path: params.path, isRepo: false, repos: [], truncated: false }
  }),
}))

const project = (id: string, extra: Partial<Project> = {}): Project => ({
  id, targetId: 'local', name: id, path: `/w/${id}`, lastOpenedAt: 0, trusted: true, ...extra,
})

describe('项目组侧栏分组', () => {
  it('成员按名称收进项目组，其余保持原顺序', () => {
    const { topLevel, membersOf } = splitProjectGroups([
      project('solo'),
      project('web', { groupId: 'g' }),
      project('g', { group: true, path: '/w' }),
      project('api', { groupId: 'g' }),
    ])
    expect(topLevel.map(({ id }) => id)).toEqual(['solo', 'g'])
    expect(membersOf.get('g')?.map(({ id }) => id)).toEqual(['api', 'web'])
  })

  it('项目组不在列表里（例如被隐藏后过滤）时成员回到顶层', () => {
    const { topLevel, membersOf } = splitProjectGroups([project('api', { groupId: 'g' })])
    expect(topLevel.map(({ id }) => id)).toEqual(['api'])
    expect(membersOf.size).toBe(0)
  })
})

describe('扫描子仓库', () => {
  it('扫描失败时返回 null', async () => {
    expect(await scanProjectRepos('local', '/old')).toBeNull()
    expect(await scanProjectRepos('local', '/w')).toMatchObject({ path: '/w', repos: [] })
  })
})

describe('用已有项目组成项目组', () => {
  it('取最近的公共父目录，Windows 忽略大小写与分隔符差异', () => {
    expect(commonParentPath(['/home/code/web', '/home/code/api/server'])).toBe('/home/code')
    expect(commonParentPath(['D:\\code\\qingcode-next', 'd:/code/orca'])).toBe('D:\\code')
    expect(commonParentPath(['D:\\a', 'D:\\b'])).toBe('D:\\')
    expect(commonParentPath(['/a', '/b'])).toBe('/')
  })

  it('跨盘符没有公共目录', () => {
    expect(commonParentPath(['C:\\work\\a', 'D:\\work\\b'])).toBeNull()
    expect(projectGroupDraft(['C:\\work\\a', 'D:\\work\\b'])).toEqual({ ok: false, reason: 'noCommonParent' })
    expect(commonParentPath(['/C:/work/a', '/D:/work/b'])).toBeNull()
    expect(commonParentPath(['/D:/a', '/D:/b'])).toBe('/D:')
  })

  it('少于两个项目或项目互相包含时不能组成', () => {
    expect(projectGroupDraft(['/w/a'])).toEqual({ ok: false, reason: 'tooFew' })
    expect(projectGroupDraft(['/w/a', '/w/a/sub'])).toEqual({ ok: false, reason: 'nested' })
  })

  it('盘符根、主目录一类的组目录标记为范围过大', () => {
    expect(projectGroupDraft(['D:\\code\\a', 'D:\\code\\b'])).toEqual({ ok: true, path: 'D:\\code', broad: false })
    expect(projectGroupDraft(['D:\\a', 'D:\\b'])).toMatchObject({ ok: true, broad: true })
    expect(isBroadGroupPath('C:\\Users\\admin')).toBe(true)
    expect(isBroadGroupPath('C:\\Users\\admin\\code')).toBe(false)
    expect(isBroadGroupPath('/home/dev')).toBe(true)
    expect(isBroadGroupPath('/srv/projects')).toBe(false)
  })
})
