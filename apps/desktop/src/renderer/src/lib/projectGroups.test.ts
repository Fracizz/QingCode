import { describe, expect, it, vi } from 'vitest'
import type { Project } from '../../../shared/backendApi'
import { scanProjectRepos, splitProjectGroups } from './projectGroups'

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
