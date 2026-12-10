// 终端分屏布局：按项目保存若干分屏组，每组 2~4 个终端左右或上下并排。
// 只记 termId 与比例，终端本身仍由 daemon 托管，断线接回与标签逻辑不变。

export type SplitDirection = 'row' | 'column'
/** ids 为组内终端顺序；sizes 为各块占比，缺省或与 ids 长度不符时均分。 */
export type SplitGroup = { ids: string[]; direction: SplitDirection; sizes?: number[] }

export const MAX_SPLIT_PANES = 4
/** 单块最小占比，避免拖到看不见。 */
export const MIN_SPLIT_FRACTION = 0.15

const equal = (count: number): number[] => Array.from({ length: count }, () => 1 / count)

/** 每块的占比；保存的比例不合法时均分。 */
export function splitSizes(group: SplitGroup): number[] {
  const { sizes, ids } = group
  if (!sizes || sizes.length !== ids.length || sizes.some((size) => !Number.isFinite(size) || size <= 0)) return equal(ids.length)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  return sizes.map((size) => size / total)
}

export function splitGroupOf(splits: readonly SplitGroup[] | undefined, termId: string | null): SplitGroup | null {
  if (!termId) return null
  return splits?.find((group) => group.ids.includes(termId)) ?? null
}

/** 去掉已关闭的终端、组间重复与不足两块的组；读取本机保存的布局时也用它校验。 */
export function normalizeSplits(splits: readonly unknown[] | undefined, liveIds?: ReadonlySet<string>): SplitGroup[] {
  const seen = new Set<string>()
  const result: SplitGroup[] = []
  for (const raw of splits ?? []) {
    if (!raw || typeof raw !== 'object') continue
    const { ids, direction, sizes } = raw as Partial<SplitGroup>
    if (!Array.isArray(ids)) continue
    const keep: number[] = []
    ids.forEach((id, index) => {
      if (typeof id !== 'string' || seen.has(id) || (liveIds && !liveIds.has(id)) || keep.length >= MAX_SPLIT_PANES) return
      seen.add(id)
      keep.push(index)
    })
    if (keep.length < 2) {
      // 不成组的终端回到普通标签，允许它之后加入别的组。
      for (const index of keep) seen.delete(ids[index] as string)
      continue
    }
    const group: SplitGroup = { ids: keep.map((index) => ids[index] as string), direction: direction === 'column' ? 'column' : 'row' }
    if (Array.isArray(sizes) && sizes.length === ids.length) {
      const kept = keep.map((index) => sizes[index])
      if (kept.every((size) => typeof size === 'number' && Number.isFinite(size) && size > 0)) {
        group.sizes = splitSizes({ ...group, sizes: kept as number[] })
      }
    }
    result.push(group)
  }
  return result
}

/** 把新终端放到 anchor 后面；anchor 已在组里就加入该组，组满时返回 null。 */
export function addSplitPane(splits: readonly SplitGroup[], anchorId: string, termId: string, direction: SplitDirection = 'row'): SplitGroup[] | null {
  const rest = removeSplitPane(splits, termId)
  const group = splitGroupOf(rest, anchorId)
  if (!group) return [...rest, { ids: [anchorId, termId], direction }]
  if (group.ids.length >= MAX_SPLIT_PANES) return null
  const ids = [...group.ids]
  ids.splice(ids.indexOf(anchorId) + 1, 0, termId)
  // 新增一块后均分，避免挤压出过窄的终端。
  return rest.map((item) => item === group ? { ids, direction: group.direction } : item)
}

/** 把终端移出所在组；组里只剩一个时解散。 */
export function removeSplitPane(splits: readonly SplitGroup[], termId: string): SplitGroup[] {
  const group = splitGroupOf(splits, termId)
  if (!group) return [...splits]
  const index = group.ids.indexOf(termId)
  const ids = group.ids.filter((id) => id !== termId)
  if (ids.length < 2) return splits.filter((item) => item !== group)
  const sizes = splitSizes(group)
  // 被移出那块的空间并给相邻的块（优先左/上）。
  const freed = sizes[index] ?? 0
  const nextSizes = sizes.filter((_, at) => at !== index)
  const receiver = Math.max(0, index - 1)
  nextSizes[receiver] = (nextSizes[receiver] ?? 0) + freed
  return splits.map((item) => item === group ? { ...group, ids, sizes: nextSizes } : item)
}

export function setSplitDirection(splits: readonly SplitGroup[], termId: string, direction: SplitDirection): SplitGroup[] {
  return splits.map((group) => group.ids.includes(termId) ? { ...group, direction } : group)
}

/** 拖动第 index 与 index+1 块之间的分隔条，fraction 为第 index 块的新占比；两块合计不变。 */
export function resizeSplitPair(group: SplitGroup, index: number, fraction: number): SplitGroup {
  const sizes = splitSizes(group)
  if (index < 0 || index + 1 >= sizes.length) return group
  const pair = sizes[index]! + sizes[index + 1]!
  const min = Math.min(MIN_SPLIT_FRACTION, pair / 2)
  const next = Math.min(pair - min, Math.max(min, fraction))
  sizes[index] = next
  sizes[index + 1] = pair - next
  return { ...group, sizes }
}

/** 双击分隔条：相邻两块均分。 */
export function equalizeSplitPair(group: SplitGroup, index: number): SplitGroup {
  const sizes = splitSizes(group)
  if (index < 0 || index + 1 >= sizes.length) return group
  const half = (sizes[index]! + sizes[index + 1]!) / 2
  sizes[index] = half
  sizes[index + 1] = half
  return { ...group, sizes }
}

export type TerminalTabUnit<T extends { termId: string }> = { group: SplitGroup | null; tabs: T[] }

/** 标签栏按单元排列：同组终端相邻显示在组内第一个成员的位置，组内按分屏顺序。 */
export function terminalTabUnits<T extends { termId: string }>(tabs: readonly T[], splits: readonly SplitGroup[] | undefined): TerminalTabUnit<T>[] {
  const byId = new Map(tabs.map((tab) => [tab.termId, tab]))
  const placed = new Set<SplitGroup>()
  const units: TerminalTabUnit<T>[] = []
  for (const tab of tabs) {
    const group = splitGroupOf(splits, tab.termId)
    if (!group) {
      units.push({ group: null, tabs: [tab] })
      continue
    }
    if (placed.has(group)) continue
    placed.add(group)
    const members = group.ids.map((id) => byId.get(id)).filter((item): item is T => item !== undefined)
    units.push(members.length > 1 ? { group, tabs: members } : { group: null, tabs: members })
  }
  return units
}

/**
 * 标签栏实际列出的单元：运行中的 Agent 终端已在侧栏对话列表里，由列表切换，不再重复占标签；
 * 普通终端、已退出的 Agent 终端和分屏组仍显示标签，保留切换、关闭与分屏入口。
 */
export function terminalStripUnits<T extends { termId: string }>(
  units: readonly TerminalTabUnit<T>[],
  listed: ReadonlySet<string>,
): TerminalTabUnit<T>[] {
  return units.filter((unit) => unit.group || !unit.tabs.every((tab) => listed.has(tab.termId)))
}
