import { describe, expect, it } from 'vitest'
import type { Project } from '../../../shared/backendApi'
import { projectRecency, sortByRecency } from './projectRecency'
import type { ThreadSummary } from './threads'

const project = (id: string, path: string, lastOpenedAt = 0, targetId = 'local'): Project =>
  ({ id, targetId, name: id, path, lastOpenedAt, trusted: true })
const thread = (cwd: string, updatedAt: number): ThreadSummary =>
  ({ id: `${cwd}-${updatedAt}`, title: '', preview: '', cwd, updatedAt, agent: 'codex' })

describe('projectRecency', () => {
  it('合并主机完整列表与项目列表，取最近的对话时间', () => {
    const a = project('a', 'C:\\Code\\A', 5)
    const b = project('b', '/srv/b', 7)
    const recency = projectRecency([a, b], [
      { targetId: 'local', cwd: null, threads: [thread('c:/code/a', 10), thread('/srv/b', 3)] },
      { targetId: 'local', cwd: '/srv/b', threads: [thread('/srv/b', 30)] },
      { targetId: 'other', cwd: null, threads: [thread('c:/code/a', 99)] },
    ])
    expect(recency.get('a')).toBe(10)
    expect(recency.get('b')).toBe(30)
  })

  it('分批加载只重读变化的列表，切换主机或项目目录时不会套用旧归属', () => {
    const projects = [project('a', '/a'), project('b', '/b'), project('remote', '/a', 0, 'other')]
    let reads = 0
    const fullList = {
      targetId: 'local', cwd: null, threads: [{
        ...thread('/a', 10),
        get updatedAt() {
          reads++
          return 10
        },
      }],
    }
    expect(projectRecency(projects, [fullList]).get('a')).toBe(10)
    const loaded = projectRecency(projects, [
      { ...fullList }, { ...fullList, targetId: 'other' },
      { targetId: 'local', cwd: '/b', threads: [thread('/b', 40)] },
    ])
    expect([...loaded.values()]).toEqual([10, 40, 10])
    expect(reads).toBe(1)
    expect([...projectRecency(projects, [{ ...fullList, cwd: '/b' }]).values()]).toEqual([0, 10, 0])
  })

  it('还没有对话数据时退回上次打开时间', () => {
    expect(projectRecency([project('a', '/a', 42)], []).get('a')).toBe(42)
  })
})

describe('sortByRecency', () => {
  it('置顶在前，其余按时间倒序，同时间保持原顺序', () => {
    const list = ['a', 'b', 'c', 'd'].map((id) => project(id, `/${id}`))
    const recency = new Map([['a', 1], ['b', 5], ['c', 5], ['d', 9]])
    expect(sortByRecency(list, recency, ['a']).map(({ id }) => id)).toEqual(['a', 'd', 'b', 'c'])
  })
})
