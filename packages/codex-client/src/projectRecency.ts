/** 未纳入本次排序的项目排在已有项目后面。 */
export function compareProjectRecency(a: string, b: string, recency: ReadonlyMap<string, number>): number {
  return (recency.get(b) ?? -1) - (recency.get(a) ?? -1)
}
