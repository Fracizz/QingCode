/** 未纳入本次排序的项目排在已有项目后面。 */
export function compareProjectRecency(a: string, b: string, recency: ReadonlyMap<string, number>): number {
  return (recency.get(b) ?? -1) - (recency.get(a) ?? -1)
}

/** 置顶项目排在最前，同一时间沿用手动顺序。 */
export function sortProjectsByRecency<T>(
  projects: readonly T[], recency: ReadonlyMap<string, number>, pinned: readonly string[], keyOf: (project: T) => string,
): T[] {
  const pinnedIds = new Set(pinned)
  return [...projects].sort((a, b) => {
    const aKey = keyOf(a)
    const bKey = keyOf(b)
    return Number(pinnedIds.has(bKey)) - Number(pinnedIds.has(aKey)) || compareProjectRecency(aKey, bKey, recency)
  })
}
