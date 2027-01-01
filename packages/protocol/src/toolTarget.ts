/** 工具步骤最能说明「对什么操作」的参数，按说明力排序。搜索先看匹配内容，再看目录。 */
const TARGET_KEYS = ['file_path', 'notebook_path', 'pattern', 'query', 'url', 'path', 'skill', 'subject', 'description']
const MAX_TARGET = 200
const MAX_ARGUMENTS = 8

function targetKey(input: Record<string, unknown>): string | undefined {
  return TARGET_KEYS.find((key) => typeof input[key] === 'string' && (input[key] as string).trim())
}

const clipLine = (line: string): string => line.length > MAX_TARGET ? `${line.slice(0, MAX_TARGET - 1)}…` : line

/** 从工具参数里取一行操作对象，例如读取的文件、搜索的内容或网址。没有时返回 undefined。 */
export function toolTarget(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const input = args as Record<string, unknown>
  const key = targetKey(input)
  return key && clipLine((input[key] as string).trim().split(/\r?\n/, 1)[0]!)
}

/** 操作对象以外的简短参数，按原顺序列出。对象和数组不列，避免把整段内容搬进详情。 */
export function toolArguments(args: unknown): [name: string, value: string][] {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return []
  const input = args as Record<string, unknown>
  const shown = targetKey(input)
  return Object.entries(input).flatMap(([name, value]): [string, string][] => {
    if (name === shown || !['string', 'number', 'boolean'].includes(typeof value)) return []
    const line = String(value).trim().replace(/\s+/g, ' ')
    return line ? [[name, clipLine(line)]] : []
  }).slice(0, MAX_ARGUMENTS)
}
