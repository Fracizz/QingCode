export type ImagePreviewSelection<T> = { images: T[]; index: number }
type ThumbnailRef = (button: HTMLButtonElement | null) => void

export function createImagePreviewGroup<T>(select: (preview: ImagePreviewSelection<T>) => void) {
  const thumbnails = new Map<HTMLButtonElement, T>()
  return {
    register(image: T, buttonRef?: ThumbnailRef) {
      return (button: HTMLButtonElement | null) => {
        if (!button) return
        thumbnails.set(button, image)
        buttonRef?.(button)
        return () => {
          thumbnails.delete(button)
          buttonRef?.(null)
        }
      }
    },
    open(button: HTMLButtonElement) {
      // 流式 Markdown 可能重挂载缩略图，翻页顺序取实际 DOM 顺序。
      const entries = [...thumbnails].sort(([left], [right]) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
      const index = entries.findIndex(([thumbnail]) => thumbnail === button)
      if (index >= 0) select({ images: entries.map(([, image]) => image), index })
    },
  }
}

export function stepImagePreview<T>(
  current: ImagePreviewSelection<T> | null,
  direction: -1 | 1,
): ImagePreviewSelection<T> | null {
  if (!current) return current
  const index = current.index + direction
  return index >= 0 && index < current.images.length ? { ...current, index } : current
}
