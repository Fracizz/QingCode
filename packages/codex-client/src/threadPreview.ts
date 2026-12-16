const MORE_COUNT = 10

/** 当前对话排在预览范围外时，替换最后一项，保持总数和原有顺序。 */
export function projectThreadPreview<T>(threads: T[], previewCount: number, pages: number, currentIndex: number) {
  if (threads.length <= previewCount) return { shown: threads, remaining: 0, canCollapse: false }

  const limit = previewCount + pages * MORE_COUNT
  const shown = threads.slice(0, limit)
  if (currentIndex >= limit && currentIndex < threads.length) shown[limit - 1] = threads[currentIndex]!
  return { shown, remaining: threads.length - shown.length, canCollapse: pages > 0 }
}

/** 主动定位另一条会话时，后面的当前项仍需一个位置。 */
export function projectThreadRevealPages(previewCount: number, index: number, currentIndex: number) {
  if (index < 0 || index === currentIndex) return 0
  const count = index + 1 + (currentIndex > index ? 1 : 0)
  return Math.max(0, Math.ceil((count - previewCount) / MORE_COUNT))
}
