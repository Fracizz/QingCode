const TOOL_PAGE_SIZE = 30

export function toolPage<T>(items: readonly T[], page: number) {
  const lastPage = Math.max(0, Math.ceil(items.length / TOOL_PAGE_SIZE) - 1)
  const currentPage = Math.min(page, lastPage)
  const start = currentPage * TOOL_PAGE_SIZE
  const end = Math.min(start + TOOL_PAGE_SIZE, items.length)
  return { currentPage, lastPage, start, end, visible: items.slice(start, end) }
}

export function updateDetailsOpen(
  event: { target: EventTarget; currentTarget: HTMLDetailsElement },
  setExpanded: (open: boolean) => void,
): void {
  // 嵌套的详情展开时只挂载自己的内容。
  if (event.target === event.currentTarget) setExpanded(event.currentTarget.open)
}
