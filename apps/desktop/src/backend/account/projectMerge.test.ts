import { describe, expect, it } from 'vitest'
import type { NodeProject, NodeProjectOp } from '@qn/protocol'
import type { Project } from '../../shared/backendApi'
import { applyProjectOps } from '../../../../../packages/server/src/account/projects'
import { availableProjects, keyOf, localProjectViews, oneSidedProjects, planProjectOps, reconcileProjects, type SnapshotEntry } from './projectMerge'

const TARGET = 'ssh-1'

const local = (path: string, patch: Partial<Project> = {}): Project => ({
  id: `local:${path}`, targetId: TARGET, name: path.split('/').pop()!, path, lastOpenedAt: 100, trusted: false, ...patch,
})
const remote = (path: string, patch: Partial<NodeProject> = {}): NodeProject => ({
  id: `node:${path}`, path, name: path.split('/').pop()!, trusted: false, lastOpenedAt: 100, ...patch,
})

/** 按 projectSync 的步骤跑一轮：出操作 → 节点应用 → 回写本机。 */
function round(projects: Project[], table: NodeProject[], base: SnapshotEntry[] | undefined, acceptsTrust = true, options: {
  owner?: boolean; addNew?: boolean; adopt?: string[]; forget?: string[]; deleted?: string[]
} = {}) {
  const { owner = true, addNew = true, adopt = [], forget = [], deleted = [] } = options
  const planned = localProjectViews(projects, TARGET)
  const missing = new Set(oneSidedProjects({ base, local: planned, remote: table, owner }).filter((path) => deleted.includes(path)).map(keyOf))
  const ops = planProjectOps({ base, local: planned, remote: table, acceptsTrust, owner, missing, forget: new Set(forget.map(keyOf)) })
  const applied = applyProjectOps(table, ops, !acceptsTrust)
  let next = 0
  const result = reconcileProjects({
    targetId: TARGET, projects, planned, base, remote: applied, acceptsTrust, owner, addNew, missing, adopt: new Set(adopt.map(keyOf)),
    createId: () => `new-${++next}`,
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

  it('手机登记的项目同步给节点所属电脑，其他电脑仍需自行添加并信任', () => {
    const nodeProjects = [remote('/phone', { trusted: true, addedFromMobile: true })]
    const options = { addNew: false }
    const home = round([], nodeProjects, undefined, true, options)
    expect(home.projects).toMatchObject([{ path: '/phone', trusted: true }])
    expect(round(home.projects, home.table, home.snapshot, true, options).ops).toEqual([])
    const away = { ...options, owner: false }
    const other = round([], nodeProjects, undefined, false, away)
    expect(other.projects).toEqual([])
    expect(round([], nodeProjects, other.snapshot, false, { ...away, adopt: ['/phone'] }).projects)
      .toMatchObject([{ path: '/phone', trusted: false }])
    expect(round([local('/phone')], nodeProjects, undefined, true, options).projects)
      .toMatchObject([{ path: '/phone', trusted: false }])
  })

  it('第二轮没有变化时不产生操作', () => {
    const first = round([local('/a', { trusted: true })], [remote('/b')], undefined)
    const second = round(first.projects, first.table, first.snapshot)
    expect(second.ops).toEqual([])
    expect(second.projects).toEqual(first.projects)
  })

  it('机器自己的电脑移除后节点表跟着变，节点表里少了的由它补回', () => {
    const first = round([local('/a'), local('/b'), local('/c')], [], undefined)
    const fromHere = round(first.projects.filter((item) => item.path !== '/a'), first.table, first.snapshot)
    expect(opKinds(fromHere.ops)).toEqual(['-/a'])
    expect(paths(fromHere.table)).toEqual(['/b', '/c'])
    const fromThere = round(fromHere.projects, fromHere.table.filter((item) => item.path !== '/b'), fromHere.snapshot)
    expect(opKinds(fromThere.ops)).toEqual(['+/b'])
    expect(paths(fromThere.projects)).toEqual(['/b', '/c'])
    expect(fromThere.removed).toEqual([])
  })

  it('只有打开时间变化时删除仍然生效', () => {
    const first = round([local('/a')], [], undefined)
    const touched = first.table.map((item) => ({ ...item, lastOpenedAt: 999 }))
    const result = round([], touched, first.snapshot)
    expect(opKinds(result.ops)).toEqual(['-/a'])
  })

  describe('别的电脑只管自己的列表', () => {
    const away = { owner: false }
    const start = (table: NodeProject[], options = {}) => round([], table, undefined, true, { ...away, ...options })
    const without = (projects: Project[], path: string) => projects.filter((item) => item.path !== path)

    it('移除不影响节点表，也不会再冒出来，可以加回来', () => {
      const first = start([remote('/a', { name: '商城' }), remote('/b')])
      const removed = round(without(first.projects, '/a'), first.table, first.snapshot, true, away)
      expect(removed.ops).toEqual([])
      expect(paths(removed.projects)).toEqual(['/b'])
      expect(availableProjects(removed.snapshot)).toEqual([{ path: '/a', name: '商城' }])
      // 那边改过、删掉又重新添加，都不会让它自动回来。
      const renamed = round(removed.projects, removed.table.map((item) => ({ ...item, name: `${item.name}2` })), removed.snapshot, true, away)
      const gone = round(renamed.projects, renamed.table.filter((item) => item.path !== '/a'), renamed.snapshot, true, away)
      expect(availableProjects(gone.snapshot)).toEqual([])
      const again = round(gone.projects, [...gone.table, remote('/a', { name: '商城' })], gone.snapshot, true, away)
      expect(paths(again.projects)).toEqual(['/b'])
      expect(availableProjects(again.snapshot)).toHaveLength(1)

      const back = round(again.projects, again.table, again.snapshot, true, { ...away, adopt: ['/a'] })
      expect(back.ops).toEqual([])
      expect(back.projects.find((item) => item.path === '/a')).toMatchObject({ name: '商城', trusted: false })
      expect(availableProjects(back.snapshot)).toEqual([])
      expect(round(back.projects, back.table, back.snapshot, true, away).ops).toEqual([])
    })

    it('移除后自己选目录加回来，沿用那边的名称和信任', () => {
      const first = start([remote('/a', { name: '商城', trusted: true })])
      const removed = round([], first.table, first.snapshot, true, away)
      const back = round([local('/a')], removed.table, removed.snapshot, true, away)
      expect(back.table[0]).toMatchObject({ name: '商城', trusted: true })
      expect(back.projects[0]).toMatchObject({ name: '商城', trusted: false })
    })

    it('那边移除后继续留在本机，不写回去，目录也没了才去掉', () => {
      const first = start([remote('/a'), remote('/b')])
      const kept = round(first.projects, [], first.snapshot, true, { ...away, deleted: ['/b'] })
      expect(kept.ops).toEqual([])
      expect(paths(kept.projects)).toEqual(['/a'])
      expect(paths(kept.removed)).toEqual(['/b'])
      const renamed = kept.projects.map((item) => ({ ...item, name: '改名' }))
      const next = round(renamed, [], kept.snapshot, true, away)
      expect(next.ops).toEqual([])
      expect(next.projects).toMatchObject([{ path: '/a', name: '改名' }])
      // 本机移除的项目目录也没了，节点表一并清掉。
      expect(opKinds(round([], first.table, first.snapshot, true, { ...away, deleted: ['/a'] }).ops)).toEqual(['-/a'])
    })

    it('隐藏两边互不影响，新增的项目会写给节点', () => {
      const first = start([remote('/a'), remote('/b')])
      const here = [...first.projects.map((item) => item.path === '/a' ? { ...item, hidden: true } : item), local('/c', { hidden: true })]
      const there = first.table.map((item) => item.path === '/b' ? { ...item, hidden: true } : item)
      const result = round(here, there, first.snapshot, true, away)
      expect(opKinds(result.ops)).toEqual(['+/c'])
      expect(result.table.filter((item) => item.hidden).map((item) => item.path)).toEqual(['/b'])
      expect(paths(result.projects.filter((item) => item.hidden))).toEqual(['/a', '/c'])
      expect(round(result.projects, result.table, result.snapshot, true, away).ops).toEqual([])
    })

    it('移除项目组不会拆掉那边的分组，加回时带上成员', () => {
      const table = [remote('/g', { group: true }), remote('/g/a', { groupPath: '/g' }), remote('/g/b', { groupPath: '/g' })]
      const first = start(table)
      const kept = first.projects.filter((item) => item.path === '/g/a').map(({ groupId: _groupId, ...item }) => item)
      const removed = round(kept, first.table, first.snapshot, true, away)
      expect(removed.ops).toEqual([])
      expect(removed.table).toEqual(table)
      expect(removed.projects).toMatchObject([{ path: '/g/a' }])
      expect(removed.projects[0]?.groupId).toBeUndefined()
      expect(availableProjects(removed.snapshot)).toEqual([{ path: '/g', name: 'g', count: 1 }])
      const back = round(removed.projects, removed.table, removed.snapshot, true, { ...away, adopt: ['/g', '/g/a', '/g/b'] })
      expect(back.ops).toEqual([])
      const group = back.projects.find((item) => item.path === '/g')!
      expect(back.projects.filter((item) => item.groupId === group.id)).toHaveLength(2)
    })

    it('只选一部分时新项目不自动添加，清掉的不再列出', () => {
      const first = start([remote('/a'), remote('/b', { hidden: true })], { addNew: false })
      expect(first.projects).toEqual([])
      expect(availableProjects(first.snapshot)).toEqual([{ path: '/a', name: 'a' }, { path: '/b', name: 'b', hidden: true }])
      const chosen = round([], first.table, first.snapshot, true, { ...away, addNew: false, adopt: ['/b'] })
      expect(chosen.projects).toMatchObject([{ path: '/b' }])
      expect(chosen.projects[0]?.hidden).toBeUndefined()
      const forgotten = round(chosen.projects, [...chosen.table, remote('/new')], chosen.snapshot, true, { ...away, addNew: false, forget: ['/a'] })
      expect(opKinds(forgotten.ops)).toEqual(['-/a'])
      expect(availableProjects(forgotten.snapshot).map((item) => item.path)).toEqual(['/new'])
    })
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

  it('多电脑账户也能经 SSH 补写旧快照中的信任，直连不能写入，节点撤销仍优先', () => {
    const desktop = [local('/old', { trusted: true })]
    const node = [remote('/old')]
    const stale = [{ ...node[0]!, localTrusted: true }]
    expect(round(desktop, node, undefined).table[0]?.trusted).toBe(true)
    const repaired = round(desktop, node, stale)
    expect(repaired.table[0]?.trusted).toBe(true)
    expect(round(repaired.projects, node, repaired.snapshot).projects[0]?.trusted).toBe(false)
    const shared = { owner: false }
    expect(round(desktop, node, stale, false, shared).ops).toEqual([])
    const ssh = round(desktop, node, stale, true, shared)
    expect(ssh.table[0]?.trusted).toBe(true)
    expect(round(ssh.projects, ssh.table, ssh.snapshot, true, shared).ops).toEqual([])
    expect(round(ssh.projects, node, ssh.snapshot, true, shared).projects[0]?.trusted).toBe(false)
  })

  it('既有项目在手机确认信任后更新所属电脑，电脑可再次撤销', () => {
    const initial = round([local('/old')], [remote('/old')], undefined)
    const trusted = [remote('/old', { trusted: true, trustedFromMobile: true })]
    const synced = round(initial.projects, trusted, initial.snapshot)
    expect(synced.projects[0]).toMatchObject({ id: 'local:/old', trusted: true })
    const revoke = round(initial.projects, synced.table, synced.snapshot)
    expect(revoke.table[0]).toMatchObject({ trusted: false })
    expect(revoke.table[0]?.trustedFromMobile).toBeUndefined()
    expect(round(initial.projects, trusted, initial.snapshot, false, { owner: false }).projects[0]?.trusted).toBe(false)
  })

  it('直连收到手机信任后，电脑撤销不会被旧的手机确认覆盖', () => {
    const phone = [remote('/old', { trusted: true, trustedFromMobile: true })]
    const synced = round([local('/old')], phone, undefined, false)
    expect(synced.projects[0]?.trusted).toBe(true)
    const revoked = round([local('/old')], phone, synced.snapshot, false)
    expect(revoked.projects[0]?.trusted).toBe(false)
    expect(revoked.ops).toEqual([])
    const writable = round(revoked.projects, phone, revoked.snapshot)
    expect(writable.table[0]?.trusted).toBe(false)
    expect(writable.table[0]?.trustedFromMobile).toBeUndefined()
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
      acceptsTrust: true, owner: true, addNew: true, createId: () => 'x',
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
      acceptsTrust: true, owner: true, addNew: true, createId: () => 'x',
    })
    expect(paths(result.projects)).toEqual(['/a', '/o'])
  })
})
