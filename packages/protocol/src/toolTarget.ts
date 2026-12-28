/** 工具步骤最能说明「对什么操作」的参数，按说明力排序。搜索先看匹配内容，再看目录。 */
const TARGET_KEYS = ['file_path', 'notebook_path', 'pattern', 'query', 'url', 'path', 'skill', 'subject', 'description']
const MAX_TARGET = 200

/** 从工具参数里取一行操作对象，例如读取的文件、搜索的内容或网址。没有时返回 undefined。 */
export function toolTarget(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const input = args as Record<string, unknown>
  for (const key of TARGET_KEYS) {
    const value = input[key]
    const line = typeof value === 'string' ? value.trim().split(/\r?\n/, 1)[0]! : ''
    if (line) return line.length > MAX_TARGET ? `${line.slice(0, MAX_TARGET - 1)}…` : line
  }
  return undefined
}
