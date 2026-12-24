import { describe, expect, it } from 'vitest'
import * as desktop from '../../../../apps/desktop/src/backend/projectStore'
import { applyProjectOps, comparablePath, normalizeProjectPath, parseProjectOps, parseStoredProjects } from './projects'

const project = (path: string, extra: object = {}) => ({ path, name: 'p', trusted: true, lastOpenedAt: 1, ...extra })

describe('节点项目表', () => {
  it('路径归一与桌面 projectStore 一致', () => {
    for (const path of [
      'D:\\Code\\App\\', 'd:/code/app', 'C:', 'C:\\', '/D:/Code/App', '/home/User/App/', '/', '  /srv/a  ',
      '\\\\Server\\Share\\Dir\\', 'relative\\Dir',
    ]) {
      expect(comparablePath(path), path).toBe(desktop.comparablePath(path))
      expect(normalizeProjectPath(path), path).toBe(desktop.normalizeProjectPath(path))
    }
  })

  it('按路径归一去重，保留 id', () => {
    const ops = parseProjectOps([{ op: 'upsert', project: project('D:\\code\\app') }])!
    const first = applyProjectOps([], ops, false, () => 'id-1')
    const next = applyProjectOps(first, parseProjectOps([{ op: 'upsert', project: project('d:/code/app/', { name: 'renamed' }) }])!,
      false, () => 'id-2')
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ id: 'id-1', name: 'renamed' })
    expect(applyProjectOps(next, [{ op: 'remove', path: 'D:/CODE/APP' }], false)).toEqual([])
  })

  it('直连来源不能改变信任状态', () => {
    const added = applyProjectOps([], parseProjectOps([{ op: 'upsert', project: project('/a') }])!, true, () => 'x')
    expect(added[0]!.trusted).toBe(false)
    const trusted = [{ ...added[0]!, trusted: true }]
    expect(applyProjectOps(trusted, parseProjectOps([{ op: 'upsert', project: project('/a', { trusted: false }) }])!, true)[0]!.trusted)
      .toBe(true)
  })

  it('任一操作无效时整批拒绝，损坏的落盘内容被忽略', () => {
    expect(parseProjectOps([{ op: 'upsert', project: project('/a') }, { op: 'remove' }])).toBeNull()
    expect(parseProjectOps([{ op: 'upsert', project: project('a\0b') }])).toBeNull()
    expect(parseStoredProjects({ projects: [{ path: '/a' }, { id: 'ok', path: '/b' }] })).toHaveLength(1)
  })
})
