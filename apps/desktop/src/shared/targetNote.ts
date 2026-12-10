export const TARGET_NOTE_LIMIT = 200

export function isTargetNote(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > TARGET_NOTE_LIMIT * 2) return false
  // 按 Unicode 字符计数，避免把增补汉字当成两个字。
  return value.length <= TARGET_NOTE_LIMIT || [...value].length <= TARGET_NOTE_LIMIT
}
