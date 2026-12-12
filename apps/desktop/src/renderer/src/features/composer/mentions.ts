import type { FsSearchMatch } from '@qn/protocol'
import { scoreNameHit } from '../explorer/searchModel'
import { baseName, detectPathStyle, relativePath } from '../explorer/treeModel'

export { appendProjectMention, applyMention, formatMention, mentionToken, type MentionToken } from '@qn/codex-client'

export type MentionCandidate = {
  /** 绝对路径（目标机上）。 */
  path: string
  /** 相对项目根、统一用 `/` 分隔，插入文本时用它。 */
  relative: string
  name: string
  score: number
}

/**
 * fs.search 的 name 模式只按文件名做子串匹配，带目录的查询（`src/ap`）只把最后一段发给服务端，
 * 目录部分交给客户端按相对路径模糊过滤。
 */
export function serverQuery(query: string): string {
  const parts = query.split(/[\\/]/)
  return (parts[parts.length - 1] ?? '').trim()
}

/** 搜索结果 → 候选：只保留项目根内的文件，按相对路径模糊打分（文件名命中优先），去重后截断。 */
export function rankMentionCandidates(
  query: string,
  matches: FsSearchMatch[],
  root: string,
  limit = 50,
): MentionCandidate[] {
  const style = detectPathStyle(root)
  const needle = query.trim().replace(/\\/g, '/')
  const seen = new Set<string>()
  const out: MentionCandidate[] = []
  for (const match of matches) {
    const rel = relativePath(root, match.path, style)
    // 不在根内时 relativePath 原样返回绝对路径；根本身返回空串。两者都不是可引用的项目文件。
    if (!rel || rel === match.path) continue
    const relative = rel.replace(/\\/g, '/')
    if (seen.has(relative)) continue
    seen.add(relative)
    const score = needle ? scoreNameHit(needle, relative) : 0
    if (score === null) continue
    out.push({ path: match.path, relative, name: baseName(relative), score })
  }
  out.sort(
    (a, b) =>
      b.score - a.score || a.relative.length - b.relative.length || a.relative.localeCompare(b.relative),
  )
  return out.slice(0, limit)
}
