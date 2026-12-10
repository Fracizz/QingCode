export type ListPlacement = 'before' | 'after'

/** 沿用已保存的顺序，新增项接在末尾。 */
export function orderByIds<T extends { id: string }>(items: T[], order: string[]): T[] {
  const remaining = new Map(items.map((item) => [item.id, item]))
  const ordered: T[] = []
  for (const id of order) {
    const item = remaining.get(id)
    if (!item) continue
    ordered.push(item)
    remaining.delete(id)
  }
  return [...ordered, ...remaining.values()]
}

export function moveId(order: string[], id: string, anchorId: string, placement: ListPlacement): string[] {
  if (id === anchorId || !order.includes(id) || !order.includes(anchorId)) return order
  const next = order.filter((entry) => entry !== id)
  next.splice(next.indexOf(anchorId) + (placement === 'after' ? 1 : 0), 0, id)
  return next.every((entry, index) => entry === order[index]) ? order : next
}
