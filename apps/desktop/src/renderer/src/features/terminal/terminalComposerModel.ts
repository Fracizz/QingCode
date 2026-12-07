// 长文本面板的位置与尺寸：相对终端区域，保存在本机，容器变小时拉回可见范围。
export type ComposerRect = { x: number; y: number; width: number; height: number }

const RECT_KEY = 'qn-terminal-composer-rect'
const MIN_WIDTH = 288
const MIN_HEIGHT = 160
export const DEFAULT_COMPOSER_RECT: ComposerRect = { x: 16, y: 12, width: 460, height: 240 }

export function clampComposerRect(rect: ComposerRect, containerWidth: number, containerHeight: number): ComposerRect {
  if (containerWidth <= 0 || containerHeight <= 0) return rect
  const width = Math.max(Math.min(MIN_WIDTH, containerWidth), Math.min(rect.width, containerWidth))
  const height = Math.max(Math.min(MIN_HEIGHT, containerHeight), Math.min(rect.height, containerHeight))
  const x = Math.max(0, Math.min(rect.x, containerWidth - width))
  const y = Math.max(0, Math.min(rect.y, containerHeight - height))
  return x === rect.x && y === rect.y && width === rect.width && height === rect.height ? rect : { x, y, width, height }
}

function isRect(value: unknown): value is ComposerRect {
  if (!value || typeof value !== 'object') return false
  const rect = value as Record<string, unknown>
  return ['x', 'y', 'width', 'height'].every((key) => typeof rect[key] === 'number' && Number.isFinite(rect[key]))
}

export function readComposerRect(): ComposerRect {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECT_KEY) ?? 'null')
    return isRect(saved) ? saved : DEFAULT_COMPOSER_RECT
  } catch {
    return DEFAULT_COMPOSER_RECT
  }
}

export function saveComposerRect(rect: ComposerRect): void {
  try {
    localStorage.setItem(RECT_KEY, JSON.stringify(rect))
  } catch {
    // 无法保存时下次打开回到默认位置。
  }
}
