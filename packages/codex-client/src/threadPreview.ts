const MORE_COUNT = 10

/** 当前对话占一个预览位，额外保留的终端入口不消耗后续批次的名额。 */
export function projectThreadPreview<T>(
  threads: T[], previewCount: number, pages: number, currentIndex: number, keepVisible?: (thread: T) => boolean,
) {
  if (threads.length <= previewCount) return { shown: threads, remaining: 0, canCollapse: false }

  const prefix = currentIndex >= previewCount ? previewCount - 1 : previewCount
  const extra = pages * MORE_COUNT
  let hidden = 0
  const shown = threads.filter((thread, index) => {
    if (index < prefix || index === currentIndex || keepVisible?.(thread)) return true
    hidden += 1
    return hidden <= extra
  })
  return { shown, remaining: threads.length - shown.length, canCollapse: extra > 0 && hidden > 0 }
}
