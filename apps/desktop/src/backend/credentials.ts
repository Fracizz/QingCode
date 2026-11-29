import { loadSecret, updateSecret, type StoredSecret } from './secretStore'
import type { TargetCredentials } from './types'

export async function loadTargetSecret(targetId: string, userData?: string): Promise<TargetCredentials | null> {
  try {
    return await loadSecret(targetId, { ...(userData !== undefined ? { userData } : {}) })
  } catch {
    // 凭据解密失败时按未提供处理，仍允许前端本次显式输入密码。
    return null
  }
}

export function updateTargetSecret(
  targetId: string,
  update: (current: StoredSecret | null) => StoredSecret | null,
  userData?: string,
  replaceUnreadable = false,
): Promise<StoredSecret | null> {
  return updateSecret(targetId, update, { ...(userData !== undefined ? { userData } : {}), replaceUnreadable })
}
