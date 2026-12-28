const key = 'qn.updates.allowBeta'

// 未选择过时沿用安装版本的更新通道。
export function readBetaPreference(): boolean | undefined {
  try {
    const value = localStorage.getItem(key)
    if (value === 'true' || value === 'false') return value === 'true'
  } catch { /* 存储不可用时由主进程选择默认通道。 */ }
  return undefined
}

export function saveBetaPreference(value: boolean): boolean {
  try {
    localStorage.setItem(key, String(value))
    return true
  } catch {
    return false
  }
}
