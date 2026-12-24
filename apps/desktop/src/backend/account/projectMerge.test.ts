import { describe, expect, it } from 'vitest'
import type { NodeProject, NodeProjectOp } from '@qn/protocol'
import type { Project } from '../../shared/backendApi'
import { applyProjectOps } from '../../../../../packages/server/src/account/projects'
import { localProjectViews, planProjectOps, reconcileProjects, type SnapshotEntry } from './projectMerge'

const TARGET = 'ssh-1'

const local = (path: string, patch: Partial<Project> = {}): Project => ({
  id: `local:${path}`, targetId: TARGET, name: path.split('/').pop()!, path, lastOpenedAt: 100, trusted: false, ...patch,
})
const remote = (path: string, patch: Partial<NodeProject> = {}): NodeProject => ({
  id: `node:${path}`, path, name: path.split('/').pop()!, trusted: false, lastOpenedAt: 100, ...patch,
})

/** 按 projectSync 的步骤跑一轮：出操作 → 节点应用 → 回写本机。 */
function round(projects: Project[], table: NodeProject[], base: SnapshotEntry[] | undefined, acceptsTrust = true) {
  const planned = localProjectViews(projects, TARGET)
  const ops = planProjectOps({ base, local: planned, remote: table, acceptsTrust })
  const applied = applyProjectOps(table, ops, !acceptsTrust)
  let next = 0
  const result = reconcileProjects({
    targetId: TARGET, projects, planned, base, remote: applied, acceptsTrust, createId: () => `new-${++next}`,
  })
  return { ...result, ops, table: applied }
}

const paths = (items: readonly { path: string }[]) => items.map((item) => item.path).sort()
const opKinds = (ops: NodeProjectOp[]) => ops.map((op) => op.op === 'remove' ? `-${op.path}` : `+${op.project.path}`)

describe('项目三方合并', () => {
  it('首次同步取并集，本机 id 保持不变', () => {
    const result = round([local('/a')], [remote('/b')], undefined)
    expect(paths(result.projects)).toEqual(['/a', '/b'])
    expect(paths(result.table)).toEqual(['/a', '/b'])
    expect(result.projects.find((item) => item.path === '/a')?.id).toBe('local:/a')
    expect(result.projects.find((item) => item.path === '/b')?.id).toBe('new-1')
  })

  it('第二轮没有变化时不产生操作', () => {
    const first = round([local('/a', { trusted: true })], [remote('/b')], undefined)
    const second = round(first.projects, first.table, first.snapshot)
    expect(second.ops).toEqual([])
    expect(second.projects).toEqual(first.projects)
  })

  it('两端的删除都能传播', () => {
    const first = round([local('/a'), local('/b'), local('/c')], [], undefined)
    const fromHere = round(first.projects.filter((item) => item.path !== '/a'), first.table, first.snapshot)
    expect(opKinds(fromHere.ops)).toEqual(['-/a'])
    expect(paths(fromHere.table)).toEqual(['/b', '/c'])
    const fromThere = round(fromHere.projects, fromHere.table.filter((item) => item.path !== '/b'), fromHere.snapshot)
    expect(fromThere.ops).toEqual([])
    expect(paths(fromThere.projects)).toEqual(['/c'])
    expect(paths(fromThere.removed)).toEqual(['/b'])
  })

  it('只有打开时间变化时删除仍然生效', () => {
    const first = round([local('/a')], [], undefined)
    const touched = first.table.map((item) => ({ ...item, lastOpenedAt: 999 }))
    const result = round([], touched, first.snapshot)
    expect(opKinds(result.ops)).toEqual(['-/a'])
  })

  it('删除与修改冲突时保留修改过的项目', () => {
    const first = round([local('/a'), local('/b')], [], undefined)
    const renamed = first.table.map((item) => item.path === '/a' ? { ...item, name: '别处改名' } : item)
    const deletedHere = round(first.projects.filter((item) => item.path !== '/a'), renamed, first.snapshot)
    expect(deletedHere.ops).toEqual([])
    expect(deletedHere.projects.find((item) => item.path === '/a')).toMatchObject({ name: '别处改名', trusted: false })

    const modifiedHere = first.projects.map((item) => item.path === '/b' ? { ...item, hidden: true } : item)
    const deletedThere = round(modifiedHere, first.table.filter((item) => item.path !== '/b'), first.snapshot)
    expect(opKinds(deletedThere.ops)).toEqual(['+/b'])
    expect(deletedThere.projects.find((item) => item.path === '/b')?.hidden).toBe(true)
  })

  it('两端改不同字段都保留，附加目录按增删合并', () => {
    const first = round([local('/a', { extraDirs: ['/x', '/y'] })], [], undefined)
    const here = first.projects.map((item) => ({ ...item, name: '本机名', extraDirs: ['/x', '/mine'] }))
    const there = first.table.map((item) => ({ ...item, hidden: true, extraDirs: ['/x', '/y', '/theirs'] }))
    const result = round(here, there, first.snapshot)
    expect(result.projects[0]).toMatchObject({ name: '本机名', hidden: true, extraDirs: ['/x', '/theirs', '/mine'] })
    expect(result.table[0]).toMatchObject({ name: '本机名', hidden: true })
  })

  it('路径按 Windows 规则归一，本机保留自己的写法', () => {
    const result = round([local('/D:/Code')], [remote('d:\\code', { name: 'Code' })], undefined)
    expect(result.projects).toHaveLength(1)
    expect(result.projects[0]?.path).toBe('/D:/Code')
    expect(result.table).toHaveLength(1)
  })

  it('项目组按组目录换算归属', () => {
    const group = local('/g', { id: 'g', group: true })
    const first = round([group, local('/g/a', { groupId: 'g' })], [remote('/w', { group: true }), remote('/w/b', { groupPath: '/w' })], undefined)
    expect(first.table.find((item) => item.path === '/g/a')?.groupPath).toBe('/g')
    const member = first.projects.find((item) => item.path === '/w/b')!
    expect(member.groupId).toBe(first.projects.find((item) => item.path === '/w')!.id)
    expect(round(first.projects, first.table, first.snapshot).ops).toEqual([])
    const left = first.projects.map((item) => item.path === '/w/b' ? { ...item, groupId: undefined } : item)
    expect(round(left, first.table, first.snapshot).table.find((item) => item.path === '/w/b')?.groupPath).toBeUndefined()
  })

  it('别处的信任不会带给本机', () => {
    const fresh = round([], [remote('/a', { trusted: true })], undefined)
    expect(fresh.projects[0]?.trusted).toBe(false)
    const again = round(fresh.projects, fresh.table, fresh.snapshot)
    expect(again.ops).toEqual([])
    expect(again.table[0]?.trusted).toBe(true)
    const existing = round([local('/a')], [remote('/a', { trusted: true })], undefined)
    expect(existing.projects[0]?.trusted).toBe(false)
    expect(existing.table[0]?.trusted).toBe(true)
  })

  it('直连会话不降级本机信任，也不反复提交', () => {
    const first = round([local('/a', { trusted: true })], [], undefined, false)
    expect(first.table[0]?.trusted).toBe(false)
    expect(first.projects[0]?.trusted).toBe(true)
    const second = round(first.projects, first.table, first.snapshot, false)
    expect(second.ops).toEqual([])
    expect(second.projects[0]?.trusted).toBe(true)
    // 之后改经 SSH 连接时把本机的信任补给节点。
    const overSsh = round(second.projects, second.table, second.snapshot)
    expect(overSsh.table[0]?.trusted).toBe(true)
  })

  it('撤销信任两个方向都生效', () => {
    const first = round([local('/a', { trusted: true })], [], undefined)
    const revokedHere = first.projects.map((item) => ({ ...item, trusted: false }))
    expect(round(revokedHere, first.table, first.snapshot).table[0]?.trusted).toBe(false)
    const revokedThere = round(first.projects, first.table.map((item) => ({ ...item, trusted: false })), first.snapshot)
    expect(revokedThere.projects[0]?.trusted).toBe(false)
    expect(revokedThere.table[0]?.trusted).toBe(false)
    expect(paths(revokedThere.revoked)).toEqual(['/a'])
  })

  it('同步期间的本机改动不会被覆盖', () => {
    const first = round([local('/a'), local('/b')], [], undefined)
    const planned = localProjectViews(first.projects, TARGET)
    const meanwhile = [
      ...first.projects.filter((item) => item.path !== '/a').map((item) => ({ ...item, name: '刚改的' })),
      local('/c'),
    ]
    const result = reconcileProjects({
      targetId: TARGET, projects: meanwhile, planned, base: first.snapshot, remote: first.table,
      acceptsTrust: true, createId: () => 'x',
    })
    expect(paths(result.projects)).toEqual(['/b', '/c'])
    expect(result.projects.find((item) => item.path === '/b')?.name).toBe('刚改的')
    const next = round(result.projects, first.table, result.snapshot)
    expect(opKinds(next.ops).sort()).toEqual(['+/b', '+/c', '-/a'])
  })

  it('其他目标的项目不受影响，节点拒收的新项目保留在本机', () => {
    const other = local('/o', { targetId: 'local' })
    const planned = localProjectViews([other, local('/a')], TARGET)
    const result = reconcileProjects({
      targetId: TARGET, projects: [other, local('/a')], planned, base: undefined, remote: [],
      acceptsTrust: true, createId: () => 'x',
    })
    expect(paths(result.projects)).toEqual(['/a', '/o'])
  })
})
