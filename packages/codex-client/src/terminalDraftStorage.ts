// 只在本窗口保存草稿。图片与文件只记录已上传的目标路径，不把截图数据写入浏览器缓存。
type StoredDraft = {
  text: string
  files: { name: string; path: string }[]
  /** 未发送的引用，与正文分开保存，恢复后仍可单独编辑和移除。 */
  annotations?: { quote: string; comment: string }[]
}

export function loadTerminalDraft(scope: string): StoredDraft | undefined {
  try {
    const saved = sessionStorage.getItem('qn.terminal.draft:' + scope)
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
  const key = 'qn.terminal.draft:' + scope
  try {
    if (!draft.text && !draft.files.length && !draft.annotations?.length) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(draft))
  } catch {
    // 避免恢复到上一次保存的旧内容。
    try { sessionStorage.removeItem(key) } catch { /* 当前窗口禁用存储。 */ }
  }
}
