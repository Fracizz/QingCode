import { describe, expect, it } from 'vitest'
import { buildGitGraph } from './gitGraph'

const commit = (hash: string, ...parents: string[]) => ({ hash, parents })
const connected = (lane: number) => ({ lane, state: 'connected' })

describe('buildGitGraph', () => {
  it('用一条轨道连接线性历史，根节点结束轨道', () => {
    expect(buildGitGraph([commit('head', 'middle'), commit('middle', 'root'), commit('root')])).toEqual({
      laneCount: 1,
      rows: [
        { lane: 0, incoming: false, through: [], parents: [connected(0)] },
        { lane: 0, incoming: true, through: [], parents: [connected(0)] },
        { lane: 0, incoming: true, through: [], parents: [] },
      ],
    })
  })

  it('展示多父合并、经过其他提交的轨道、共享祖先并线', () => {
    const history = [
      commit('merge', 'main', 'side', 'third'),
      commit('side', 'fork'), commit('main', 'fork'), commit('third', 'fork'), commit('fork'),
    ]
    expect(buildGitGraph(history)).toEqual({
      laneCount: 3,
      rows: [
        { lane: 0, incoming: false, through: [], parents: [connected(0), connected(1), connected(2)] },
        { lane: 1, incoming: true, through: [connected(0), connected(2)], parents: [connected(1)] },
        { lane: 0, incoming: true, through: [connected(1), connected(2)], parents: [connected(1)] },
        { lane: 2, incoming: true, through: [connected(1)], parents: [connected(1)] },
        { lane: 1, incoming: true, through: [], parents: [] },
      ],
    })
  })

  it('追加分页时，已有节点的位置保持稳定，待加载父链连到对应行', () => {
    const firstPage = [commit('merge', 'main', 'side'), commit('side', 'fork')]
    const previous = buildGitGraph(firstPage, { hasMore: true })!
    expect(previous.rows[0]?.parents).toEqual([{ lane: 0, state: 'pending' }, connected(1)])
    expect(previous.rows[1]?.through).toEqual([{ lane: 0, state: 'pending' }])

    const next = buildGitGraph([...firstPage, commit('main', 'fork'), commit('fork')])!
    expect(next.rows.slice(0, 2).map((row) => row.lane)).toEqual(previous.rows.map((row) => row.lane))
    expect(next.rows[2]).toEqual({ lane: 0, incoming: true, through: [connected(1)], parents: [connected(1)] })
    expect(next.rows[3]).toEqual({ lane: 1, incoming: true, through: [], parents: [] })
  })

  it('不完整或乱序历史不把未知父提交接到相邻行', () => {
    const history = [
      commit('head', 'unavailable'), commit('parent-above'), commit('child', 'parent-above'), commit('boundary'),
    ]
    expect(buildGitGraph(history)?.rows).toEqual([
      { lane: 0, incoming: false, through: [], parents: [{ lane: 0, state: 'missing' }] },
      { lane: 0, incoming: false, through: [], parents: [] },
      { lane: 0, incoming: false, through: [], parents: [{ lane: 0, state: 'missing' }] },
      { lane: 0, incoming: false, through: [], parents: [] },
    ])
  })

  it('对按路径筛选的日志停用拓扑，空历史没有轨道', () => {
    expect(buildGitGraph([commit('head', 'parent'), commit('parent')], { path: 'src/example.ts' })).toBeNull()
    expect(buildGitGraph([])).toEqual({ rows: [], laneCount: 0 })
  })
})
