import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  basenameOf,
  createProjectId,
  isPathWithin,
  listProjects,
  normalizeProjectPath,
  normalizeProjects,
  projectKey,
  readProjects,
  removeProject,
  serializeProjects,
  sortProjects,
  upsertProject,
  upsertProjectGroup,
  writeProjects,
} from './projectStore'

vi.mock('node:fs/promises', { spy: true })
vi.mock('node:os', { spy: true })

const tempDirs: string[] = []

afterEach(async () => {
  vi.resetAllMocks()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const project = (id: string, targetId: string, path: string, lastOpenedAt = 1) => ({
  id,
  targetId,
  name: `${id}-name`,
  path,
  lastOpenedAt,
  trusted: true,
})

describe('basenameOf / normalizeProjectPath', () => {
  it('同时处理 Windows 与 POSIX 路径', () => {
    expect(basenameOf('C:\\work\\my-app\\')).toBe('my-app')
    expect(basenameOf('/home/user/my-app')).toBe('my-app')
    expect(basenameOf('/')).toBe('/')
    expect(normalizeProjectPath('/home/user/my-app/')).toBe('/home/user/my-app')
    expect(normalizeProjectPath('C:\\work\\')).toBe('C:\\work')
    expect(projectKey('local', 'C:\\work\\')).toBe(projectKey('local', 'C:\\work'))
  })
})

describe('normalizeProjects', () => {
  it('过滤无效条目、按 targetId+path 去重、补默认 name', () => {
    const result = normalizeProjects([
      project('a', 'local', 'C:\\work\\app', 10),
      { ...project('b', 'local', 'C:\\work\\app\\', 99), extra: 'drop' },
      { id: 'c', targetId: 'local', name: '', path: '/srv/demo', lastOpenedAt: 5 },
      null,
      { id: 'd', targetId: '', path: 'x' },
      { id: 'e', targetId: 'local', path: '' },
      { ...project('f', 'ssh-1', '/srv/f'), lastOpenedAt: 'bad' },
    ])
    expect(result).toHaveLength(3)
    expect(result[0]).toEqual({
      id: 'a', targetId: 'local', name: 'a-name', path: 'C:\\work\\app', lastOpenedAt: 10, trusted: true,
    })
    expect(result.find((p) => p.id === 'c')?.name).toBe('demo')
    expect(result.find((p) => p.id === 'f')?.lastOpenedAt).toBe(0)
    expect(result.map((p) => p.lastOpenedAt)).toEqual([10, 5, 0])
  })

  it('非数组输入退化为空数组', () => {
    expect(normalizeProjects({ foo: 1 })).toEqual([])
  })
})

describe('sortProjects / listProjects', () => {
  it('按 lastOpenedAt 降序，可按目标过滤', () => {
    const list = [project('a', 'local', 'p1', 1), project('b', 'ssh-1', 'p2', 30), project('c', 'local', 'p3', 20)]
    expect(sortProjects(list).map((p) => p.id)).toEqual(['b', 'c', 'a'])
    expect(listProjects(list, 'local').map((p) => p.id)).toEqual(['c', 'a'])
  })
})

describe('upsertProject / removeProject', () => {
  it('新增用生成 id；同 targetId+path 更新时保留 id 与名称并刷新时间', () => {
    const first = upsertProject([], { targetId: 'local', path: '/srv/demo/' }, 'p-new', 100)
    expect(first.project).toEqual({
      id: 'p-new', targetId: 'local', name: 'demo', path: '/srv/demo', lastOpenedAt: 100, trusted: false,
    })

    const updated = upsertProject(
      first.projects,
      { targetId: 'local', path: '/srv/demo', name: '改名' },
      'ignored',
      200
    )
    expect(updated.projects).toHaveLength(1)
    expect(updated.project.id).toBe('p-new')
    expect(updated.project.name).toBe('改名')
    expect(updated.project.lastOpenedAt).toBe(200)
  })

  it('显式 lastOpenedAt 保留旧版时间戳；指定 id 时按 id 更新', () => {
    const result = upsertProject(
      [],
      { id: 'legacy-1', targetId: 'local', path: 'D:\\p', lastOpenedAt: 1_700_000_000_000 },
      'ignored',
      Date.now()
    )
    expect(result.project.lastOpenedAt).toBe(1_700_000_000_000)
    expect(createProjectId()).toMatch(/^project-/)
  })

  it('路径或目标为空时抛错；删除按 id', () => {
    expect(() => upsertProject([], { targetId: 'local', path: '  ' }, 'x')).toThrow()
    expect(() => upsertProject([], { targetId: '', path: '/p' }, 'x')).toThrow()
    const list = normalizeProjects([project('a', 'local', 'p1'), project('b', 'local', 'p2')])
    expect(removeProject(list, 'a').map((p) => p.id)).toEqual(['b'])
  })
})

describe('工作区信任', () => {
  it('旧数据缺少 trusted 时迁移为已信任，显式 false 保留', () => {
    const [legacy, untrusted] = normalizeProjects([
      { id: 'a', targetId: 'local', path: '/a', lastOpenedAt: 2 },
      { id: 'b', targetId: 'local', path: '/b', lastOpenedAt: 1, trusted: false },
    ])
    expect(legacy?.trusted).toBe(true)
    expect(untrusted?.trusted).toBe(false)
  })

  it('新项目默认不信任；更新时未传 trusted 保留原状态，显式传值则覆盖', () => {
    const added = upsertProject([], { targetId: 'local', path: '/p' }, 'p1', 1)
    expect(added.project.trusted).toBe(false)
    const trusted = upsertProject(added.projects, { id: 'p1', targetId: 'local', path: '/p', trusted: true }, 'x', 2)
    expect(trusted.project.trusted).toBe(true)
    const renamed = upsertProject(trusted.projects, { id: 'p1', targetId: 'local', path: '/p', name: 'n' }, 'x', 3)
    expect(renamed.project.trusted).toBe(true)
  })
})

describe('serializeProjects', () => {
  it('只写白名单字段', () => {
    const withPassword = { ...project('a', 'local', 'p', 3), password: 'never' }
    const text = serializeProjects([withPassword])
    expect(text).not.toContain('never')
    expect(JSON.parse(text)).toEqual([project('a', 'local', 'p', 3)])
  })
})

describe('readProjects / writeProjects', () => {
  it('原子写可读回，缺文件与损坏文件都返回空数组', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qn-projects-'))
    tempDirs.push(dir)
    expect(await readProjects(dir)).toEqual([])

    const list = upsertProject([], { targetId: 'local', path: '/srv/demo' }, 'p1').projects
    await writeProjects(dir, list)
    expect(await readProjects(dir)).toEqual(list)
    expect((await readdir(dir)).sort()).toEqual(['projects.json'])

    await writeFile(join(dir, 'projects.json'), '{bad json', 'utf8')
    expect(await readProjects(dir)).toEqual([])
    await writeProjects(dir, list)
    expect(JSON.parse(await readFile(join(dir, 'projects.json'), 'utf8'))).toEqual(list)
  })

  it('Windows 重命名遇到短暂占用后自动重试并完成保存', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qn-projects-'))
    tempDirs.push(dir)
    const before = [project('a', 'local', '/a')]
    const after = [...before, project('b', 'local', '/b')]
    await writeProjects(dir, before)

    vi.mocked(platform).mockReturnValue('win32')
    vi.mocked(rename).mockClear().mockRejectedValueOnce(Object.assign(new Error('文件暂时被占用'), { code: 'EPERM' }))
    await writeProjects(dir, after)

    const { calls } = vi.mocked(rename).mock
    expect(calls).toHaveLength(2)
    expect(calls[0]?.[0]).toMatch(/projects\.json\.tmp-.+$/)
    expect(calls[1]).toEqual(calls[0])
    expect(await readProjects(dir)).toEqual(after)
    expect(await readdir(dir)).toEqual(['projects.json'])
  })

  it('Windows 重命名持续失败时保留原文件并清理临时文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qn-projects-'))
    tempDirs.push(dir)
    const before = [project('a', 'local', '/a')]
    await writeProjects(dir, before)

    const error = Object.assign(new Error('文件持续被占用'), { code: 'EPERM' })
    vi.mocked(platform).mockReturnValue('win32')
    vi.mocked(rename).mockClear().mockRejectedValue(error)
    await expect(writeProjects(dir, [])).rejects.toBe(error)

    expect(rename).toHaveBeenCalledTimes(6)
    expect(await readProjects(dir)).toEqual(before)
    expect(await readdir(dir)).toEqual(['projects.json'])
  })

  it('读取权限错误不会返回空项目列表', async () => {
    const error = Object.assign(new Error('文件无法读取'), { code: 'EACCES' })
    vi.mocked(readFile).mockRejectedValueOnce(error)
    await expect(readProjects('unused')).rejects.toBe(error)
  })
})

describe('项目隐藏', () => {
  it('隐藏状态落盘；未传 hidden 的保存沿用原状态，显式 false 恢复显示', () => {
    const added = upsertProject([], { targetId: 'local', path: '/p' }, 'p1', 1)
    expect(added.project.hidden).toBeUndefined()
    const hidden = upsertProject(added.projects, { id: 'p1', targetId: 'local', path: '/p', hidden: true }, 'x', 2)
    expect(hidden.project.hidden).toBe(true)
    expect(JSON.parse(serializeProjects(hidden.projects))[0].hidden).toBe(true)
    const opened = upsertProject(hidden.projects, { id: 'p1', targetId: 'local', path: '/p' }, 'x', 3)
    expect(opened.project.hidden).toBe(true)
    const shown = upsertProject(opened.projects, { id: 'p1', targetId: 'local', path: '/p', hidden: false }, 'x', 4)
    expect('hidden' in shown.project).toBe(false)
    expect(normalizeProjects([{ id: 'a', targetId: 'local', path: '/a', hidden: 'yes' }])[0]).not.toHaveProperty('hidden')
  })
})

describe('项目组', () => {
  let seq = 0
  const nextId = () => `project-${++seq}`

  it('按 POSIX 与 Windows 规则判断子目录', () => {
    expect(isPathWithin('/work', '/work/api')).toBe(true)
    expect(isPathWithin('/work', '/work')).toBe(false)
    expect(isPathWithin('/work', '/workshop/api')).toBe(false)
    expect(isPathWithin('/Work', '/work/api')).toBe(false)
    expect(isPathWithin('/', '/srv')).toBe(true)
    expect(isPathWithin('D:\\Code', 'd:\\code\\fe')).toBe(true)
    expect(isPathWithin('D:\\', 'D:\\code')).toBe(true)
    expect(isPathWithin('D:\\code', 'D:\\codex')).toBe(false)
    expect(isPathWithin('D:\\code', '/D:/code/api')).toBe(true)
  })

  it('导入时保存项目组和成员，已有项目沿用 ID、信任和打开时间', () => {
    const existing = upsertProject([], { targetId: 'ssh', path: '/work/api', trusted: false }, 'old-api', 5).projects
    const { projects, group, members } = upsertProjectGroup(existing, {
      targetId: 'ssh', path: '/work/', trusted: true, memberPaths: ['/work/api', '/work/web', '/work/web/'],
    }, nextId, 10)
    expect(group).toMatchObject({ path: '/work', group: true, trusted: true, name: 'work' })
    expect(group.groupId).toBeUndefined()
    expect(members.map((item) => [item.id, item.path, item.trusted, item.groupId, item.lastOpenedAt])).toEqual([
      ['old-api', '/work/api', false, group.id, 5],
      [expect.any(String), '/work/web', true, group.id, 10],
    ])
    expect(projects).toHaveLength(3)

    // 重新导入沿用组 ID，并把新仓库加入。
    const again = upsertProjectGroup(projects, { targetId: 'ssh', path: '/work', trusted: false, memberPaths: ['/work/ops'] }, nextId, 20)
    expect(again.group.id).toBe(group.id)
    expect(again.group.trusted).toBe(true)
    expect(again.projects.filter((item) => item.groupId === group.id).map((item) => item.path).sort())
      .toEqual(['/work/api', '/work/ops', '/work/web'])
    expect(again.members[0]?.trusted).toBe(false)
  })

  it('拒绝目录之外的成员和空成员列表', () => {
    expect(() => upsertProjectGroup([], { targetId: 'local', path: '/work', trusted: true, memberPaths: ['/other/api'] }, nextId))
      .toThrow('项目组成员必须位于项目组目录之内')
    expect(() => upsertProjectGroup([], { targetId: 'local', path: '/work', trusted: true, memberPaths: ['/work'] }, nextId))
      .toThrow('项目组成员必须位于项目组目录之内')
    expect(() => upsertProjectGroup([], { targetId: 'local', path: '/work', trusted: true, memberPaths: [] }, nextId))
      .toThrow('项目组至少需要一个项目')
  })

  it('移出项目组、移除项目组或归属失效时，成员保留在顶层', () => {
    const { projects, group, members } = upsertProjectGroup([], {
      targetId: 'local', path: '/work', trusted: true, memberPaths: ['/work/api', '/work/web'],
    }, nextId)
    const api = members[0]!
    const ungrouped = upsertProject(projects, { id: api.id, targetId: 'local', path: api.path, groupId: null }, 'unused').projects
    expect(ungrouped.find((item) => item.id === api.id)?.groupId).toBeUndefined()
    // 未传 groupId 的普通保存保持归属。
    const renamed = upsertProject(projects, { id: api.id, targetId: 'local', path: api.path, name: 'API' }, 'unused').projects
    expect(renamed.find((item) => item.id === api.id)?.groupId).toBe(group.id)

    const removed = removeProject(projects, group.id)
    expect(removed.map((item) => item.groupId)).toEqual([undefined, undefined])

    const parsed = normalizeProjects([
      ...projects.map((item) => ({ ...item })),
      { id: 'elsewhere', targetId: 'other', path: '/work/x', groupId: group.id },
      { id: 'outside', targetId: 'local', path: '/srv/x', groupId: group.id },
      { id: 'nested', targetId: 'local', path: '/work/n', group: true, groupId: group.id },
    ])
    expect(parsed.find((item) => item.id === 'elsewhere')?.groupId).toBeUndefined()
    expect(parsed.find((item) => item.id === 'outside')?.groupId).toBeUndefined()
    expect(parsed.find((item) => item.id === 'nested')?.groupId).toBeUndefined()
    expect(parsed.filter((item) => item.groupId === group.id)).toHaveLength(2)
    expect(JSON.parse(serializeProjects(projects)).find((item: { id: string }) => item.id === group.id).group).toBe(true)
  })
})
