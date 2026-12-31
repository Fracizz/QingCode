// 只在本窗口保存草稿。图片与文件只记录已上传的目标路径，不把截图数据写入浏览器缓存。
type StoredDraft = {
  text: string
  files: { name: string; path: string }[]
  /** 未发送的引用，与正文分开保存，恢复后仍可单独编辑和移除。 */
  annotations?: { quote: string; comment: string }[]
}

const PREFIX = 'qn.terminal.draft:'
const listeners = new Set<() => void>()
let unsent: Set<string> | undefined

const hasContent = ({ text, files, annotations }: StoredDraft) => !!(text.trim() || files.length || annotations?.length)

/** Scopes with unsent content. Read once from storage so drafts restored after a reload are included. */
function unsentScopes(): Set<string> {
  if (unsent) return unsent
  unsent = new Set()
  try {
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index)
      if (!key?.startsWith(PREFIX)) continue
      const scope = key.slice(PREFIX.length)
      const draft = loadTerminalDraft(scope)
      if (draft && hasContent(draft)) unsent.add(scope)
    }
  } catch {
    // Without storage access only drafts saved from now on are tracked.
  }
  return unsent
}

export function findTerminalDraft(match: (scope: string) => boolean): string | undefined {
  for (const scope of unsentScopes()) if (match(scope)) return scope
}

export const hasTerminalDraft = (match: (scope: string) => boolean): boolean => findTerminalDraft(match) !== undefined

/** Notifies when a draft appears or is cleared, not on every edit. */
export function subscribeTerminalDrafts(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function loadTerminalDraft(scope: string): StoredDraft | undefined {
  try {
    const saved = sessionStorage.getItem(PREFIX + scope)
    if (!saved) return
    const draft: StoredDraft = JSON.parse(saved)
    if (typeof draft?.text === 'string' && Array.isArray(draft.files) && draft.files.every((item) =>
      typeof item?.name === 'string' && typeof item.path === 'string' && item.path) &&
      (draft.annotations === undefined || (Array.isArray(draft.annotations) && draft.annotations.every((item) =>
        typeof item?.quote === 'string' && typeof item.comment === 'string')))) return draft
  } catch {
    // 无存储权限时仍可使用内存草稿。
  }
}

export function saveTerminalDraft(scope: string, draft: StoredDraft) {
  const key = PREFIX + scope
  const scopes = unsentScopes()
  const filled = hasContent(draft)
  try {
    if (!draft.text && !draft.files.length && !draft.annotations?.length) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(draft))
  } catch {
    // 避免恢复到上一次保存的旧内容。
    try { sessionStorage.removeItem(key) } catch { /* 当前窗口禁用存储。 */ }
  }
  if (filled === scopes.has(scope)) return
  if (filled) scopes.add(scope)
  else scopes.delete(scope)
  for (const listener of listeners) listener()
}
