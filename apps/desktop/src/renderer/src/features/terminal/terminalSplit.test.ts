import { describe, expect, it } from 'vitest'
import {
  addSplitPane,
  equalizeSplitPair,
  MAX_SPLIT_PANES,
  normalizeSplits,
  removeSplitPane,
  resizeSplitPair,
  setSplitDirection,
  splitGroupOf,
  splitSizes,
  terminalStripUnits,
  terminalTabUnits,
  type SplitGroup,
} from './terminalSplit'

const tab = (termId: string) => ({ termId })

describe('terminalSplit', () => {
  it('新建分屏时与 anchor 组成一组，已在组里则插到 anchor 后面并均分', () => {
    const first = addSplitPane([], 'a', 'b')!
    expect(first).toEqual([{ ids: ['a', 'b'], direction: 'row' }])
    const resized = [resizeSplitPair(first[0]!, 0, 0.7)]
    const second = addSplitPane(resized, 'a', 'c')!
    expect(second).toEqual([{ ids: ['a', 'c', 'b'], direction: 'row' }])
    expect(splitSizes(second[0]!)).toEqual([1 / 3, 1 / 3, 1 / 3])
  })

  it('组满时拒绝加入', () => {
    const full: SplitGroup[] = [{ ids: Array.from({ length: MAX_SPLIT_PANES }, (_, index) => `t${index}`), direction: 'row' }]
    expect(addSplitPane(full, 't0', 'x')).toBeNull()
  })

  it('移出终端时把空间让给相邻块，只剩一块就解散', () => {
    const splits: SplitGroup[] = [{ ids: ['a', 'b', 'c'], direction: 'column', sizes: [0.5, 0.25, 0.25] }]
    const removed = removeSplitPane(splits, 'b')
    expect(removed).toEqual([{ ids: ['a', 'c'], direction: 'column', sizes: [0.75, 0.25] }])
    expect(removeSplitPane(removed, 'a')).toEqual([])
    expect(removeSplitPane(removed, 'zzz')).toEqual(removed)
  })

  it('校验保存的布局：去掉已关闭、重复和不足两块的组，比例归一', () => {
    const raw = [
      { ids: ['a', 'b', 'gone'], direction: 'column', sizes: [2, 1, 1] },
      { ids: ['b', 'c'], direction: 'row' },
      { ids: ['d', 'e'], direction: 'weird' },
      'junk',
      { ids: 'x' },
    ]
    expect(normalizeSplits(raw, new Set(['a', 'b', 'c', 'd', 'e']))).toEqual([
      { ids: ['a', 'b'], direction: 'column', sizes: [2 / 3, 1 / 3] },
      { ids: ['d', 'e'], direction: 'row' },
    ])
    // 组被拆掉后成员可以加入后面的组。
    expect(normalizeSplits([{ ids: ['a', 'gone'] }, { ids: ['a', 'b'] }], new Set(['a', 'b']))).toEqual([
      { ids: ['a', 'b'], direction: 'row' },
    ])
  })

  it('拖动分隔条保持两块合计，并限制最小占比', () => {
    const group: SplitGroup = { ids: ['a', 'b', 'c'], direction: 'row' }
    const resized = resizeSplitPair(group, 1, 0.01)
    const sizes = splitSizes(resized)
    expect(sizes[0]).toBeCloseTo(1 / 3)
    expect(sizes[1]).toBeCloseTo(0.15)
    expect(sizes[1]! + sizes[2]!).toBeCloseTo(2 / 3)
    for (const size of splitSizes(equalizeSplitPair(resized, 1))) expect(size).toBeCloseTo(1 / 3)
    expect(resizeSplitPair(group, 2, 0.5)).toBe(group)
  })

  it('切换方向只影响所在组', () => {
    const splits: SplitGroup[] = [{ ids: ['a', 'b'], direction: 'row' }, { ids: ['c', 'd'], direction: 'row' }]
    expect(setSplitDirection(splits, 'd', 'column')).toEqual([{ ids: ['a', 'b'], direction: 'row' }, { ids: ['c', 'd'], direction: 'column' }])
    expect(splitGroupOf(splits, 'c')).toBe(splits[1])
    expect(splitGroupOf(splits, null)).toBeNull()
  })

  it('标签栏把同组终端放在组内第一个成员的位置', () => {
    const tabs = ['a', 'b', 'c', 'd'].map(tab)
    const units = terminalTabUnits(tabs, [{ ids: ['d', 'b'], direction: 'row' }])
    expect(units.map((unit) => unit.tabs.map((item) => item.termId))).toEqual([['a'], ['d', 'b'], ['c']])
    expect(units[1]!.group?.ids).toEqual(['d', 'b'])
    // 组内成员只剩一个可见标签时按普通标签显示。
    expect(terminalTabUnits([tab('a')], [{ ids: ['a', 'x'], direction: 'row' }])).toEqual([{ group: null, tabs: [tab('a')] }])
  })

  it('标签栏隐藏侧栏已列出的运行中 Agent 终端，分屏组整组保留', () => {
    const tabs = ['a', 'b', 'c', 'd'].map(tab)
    const units = terminalTabUnits(tabs, [{ ids: ['c', 'd'], direction: 'row' }])
    const strip = terminalStripUnits(units, new Set(['b', 'c']))
    expect(strip.map((unit) => unit.tabs.map((item) => item.termId))).toEqual([['a'], ['c', 'd']])
  })
})
