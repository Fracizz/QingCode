/** 输入框卡片最多占对话区高度的一半，始终给消息留出空间。 */
const MAX_RATIO = 0.5
/**
 * 编辑区的最小高度，与各端空草稿的高度一致。
 * The main chat fits two lines at the default font size, so a second line does not resize the card. Side chat keeps one.
 */
export const DESKTOP_COMPOSER_MIN_HEIGHT = 76
export const SIDE_COMPOSER_MIN_HEIGHT = 56
export const MOBILE_COMPOSER_MIN_HEIGHT = 42

/** 存储里的旧值或损坏值回落到自动高度。 */
export function parseComposerHeight(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

/**
 * chrome 是卡片里编辑区以外的高度（附件、工具行等）。
 * 空间不足时只收紧显示高度，不改用户保存的值，窗口变大或键盘收起后自动恢复。
 */
export function composerHeightLayout(height: number | null, min: number, available: number, chrome: number) {
  const max = Math.max(min, Math.floor(available * MAX_RATIO - chrome))
  return { max, height: height === null ? null : Math.min(max, Math.max(min, height)) }
}
