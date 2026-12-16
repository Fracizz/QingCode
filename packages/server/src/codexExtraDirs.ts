/** Codex 会话套用项目附加目录的纯逻辑：写入范围、技能列表、技能选择与说明。 */
import { targetPathKey } from '@qn/protocol'
import { isRecord } from './agentV2'
import { extraDirOf, extraDirsInstructions, extraSkillPrompt } from './projectDirs'

/** 从 thread/start、thread/read、thread/list 等响应里取出对话 ID 与工作目录。 */
export function threadCwdsOf(result: unknown): Array<[string, string]> {
  if (!isRecord(result)) return []
  const threads = [result.thread, ...(Array.isArray(result.data) ? result.data : [])]
  return threads.flatMap((thread) =>
    isRecord(thread) && typeof thread.id === 'string' && typeof thread.cwd === 'string' && thread.cwd
      ? [[thread.id, thread.cwd] as [string, string]]
      : [])
}

/** 只扩大 workspaceWrite 的可写目录；只读和完全访问保持原样，返回 undefined 表示不改。 */
export function withExtraWritableRoots(policy: unknown, dirs: readonly string[]): Record<string, unknown> | undefined {
  if (!isRecord(policy) || policy.type !== 'workspaceWrite' || dirs.length === 0) return undefined
  const roots = Array.isArray(policy.writableRoots)
    ? policy.writableRoots.filter((root): root is string => typeof root === 'string')
    : []
  const seen = new Set(roots.map(targetPathKey))
  const added = dirs.filter((dir) => {
    const key = targetPathKey(dir)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return added.length > 0 ? { ...policy, writableRoots: [...roots, ...added] } : undefined
}

/**
 * Codex 只按 cwd 加载技能，选中附加目录里的技能时保留原选择，再补一段文字让 Codex 先读技能文件。
 * 返回 undefined 表示输入里没有这类技能。
 */
export function withExtraSkillPrompts(input: unknown, dirs: readonly string[]): unknown[] | undefined {
  if (!Array.isArray(input) || dirs.length === 0) return undefined
  let changed = false
  const next = input.flatMap((item) => {
    if (!isRecord(item) || item.type !== 'skill' || typeof item.path !== 'string' || !extraDirOf(dirs, item.path)) return [item]
    changed = true
    const name = typeof item.name === 'string' && item.name ? item.name : item.path
    return [item, { type: 'text', text: extraSkillPrompt(name, item.path), text_elements: [] }]
  })
  return changed ? next : undefined
}

/** 在已有开发者说明后追加附加目录说明。 */
export function withExtraInstructions(existing: unknown, dirs: readonly string[]): string {
  const note = extraDirsInstructions(dirs)
  return typeof existing === 'string' && existing.trim() ? `${existing}\n\n${note}` : note
}

/** skills/list 的每个 cwd 后面追加它的附加目录，客户端按名称去重时主项目的同名技能优先。 */
export function expandSkillCwds(cwds: unknown, extrasFor: (cwd: string) => string[]): string[] | undefined {
  if (!Array.isArray(cwds)) return undefined
  const requested = cwds.filter((cwd): cwd is string => typeof cwd === 'string' && cwd.length > 0)
  const seen = new Set(requested.map(targetPathKey))
  const extras = requested.flatMap((cwd) => extrasFor(cwd)).filter((dir) => {
    const key = targetPathKey(dir)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return extras.length > 0 ? [...requested, ...extras] : undefined
}
