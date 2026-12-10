import { describe, expect, it, vi } from 'vitest'
import { PROJECT_EXTRA_DIRS_METHOD } from '@qn/protocol'
import type { Project } from '../shared/backendApi'
import { extraDirsEntries, syncProjectExtraDirs } from './projectExtraDirs'
import { normalizeProjects, upsertProject } from './projectStore'

const project = (fields: Partial<Project>): Project => ({
  id: 'p1', targetId: 'local', name: 'app', path: '/srv/app', lastOpenedAt: 1, trusted: true, ...fields,
})

describe('项目附加目录保存', () => {
  it('读取时清理非法路径，省略时沿用，空数组清除', () => {
    const [loaded] = normalizeProjects([{ ...project({}), extraDirs: ['/srv/api/', 'relative', '/srv/app', '/srv/api'] }])
    expect(loaded?.extraDirs).toEqual(['/srv/api'])
    const kept = upsertProject([loaded!], { targetId: 'local', path: '/srv/app', name: 'renamed' }, 'new').project
    expect(kept.extraDirs).toEqual(['/srv/api'])
    const cleared = upsertProject([loaded!], { targetId: 'local', path: '/srv/app', extraDirs: [] }, 'new').project
    expect(cleared).not.toHaveProperty('extraDirs')
    expect(normalizeProjects([project({})])[0]).not.toHaveProperty('extraDirs')
  })
})

describe('同步到目标机', () => {
  it('只发送该目标的项目，未信任的项目不交出附加目录', () => {
    expect(extraDirsEntries([
      project({ extraDirs: ['/srv/api'] }),
      project({ id: 'p2', path: '/srv/untrusted', trusted: false, extraDirs: ['/srv/x'] }),
      project({ id: 'p3', path: '/srv/plain' }),
      project({ id: 'p4', targetId: 'other', extraDirs: ['/y'] }),
    ], 'local')).toEqual([
      { cwd: '/srv/app', dirs: ['/srv/api'] },
      { cwd: '/srv/untrusted', dirs: [] },
      { cwd: '/srv/plain', dirs: [] },
    ])
  })

  it('旧版 daemon 不认识方法时静默跳过，其他错误照常抛出', async () => {
    const request = vi.fn().mockResolvedValue({})
    const entries = [{ cwd: '/srv/app', dirs: ['/srv/api'] }]
    await syncProjectExtraDirs(request, entries)
    expect(request).toHaveBeenCalledWith(PROJECT_EXTRA_DIRS_METHOD, { entries })
    await syncProjectExtraDirs(request, [])
    expect(request).toHaveBeenCalledTimes(1)
    await expect(syncProjectExtraDirs(() => Promise.reject(Object.assign(new Error('未知方法'), { code: 'method' })), entries)).resolves.toBeUndefined()
    await expect(syncProjectExtraDirs(() => Promise.reject(Object.assign(new Error('x'), { code: 'internal' })), entries)).rejects.toThrow('x')
  })
})
