/**
 * 项目附加目录：对话仍以主项目为工作目录，附加目录以真实路径交给 Agent 读写并加载其中的技能。
 * 电脑端保存设置，连接目标时同步给目标机 daemon，由 daemon 按会话 cwd 套用到三种 Agent。
 */
export const PROJECT_EXTRA_DIRS_METHOD = 'projects.extraDirs.set'

/** 单个项目最多的附加目录数，避免误操作把大量目录塞进 Agent 参数。 */
export const MAX_PROJECT_EXTRA_DIRS = 16

export type ProjectExtraDirsEntry = { cwd: string; dirs: string[] }

/** 按 cwd 覆盖；dirs 为空表示清除该项目的附加目录。 */
export type ProjectExtraDirsSetParams = { entries: ProjectExtraDirsEntry[] }
export type ProjectExtraDirsSetResult = { entries: ProjectExtraDirsEntry[] }

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/

/** 盘符、UNC 和 POSIX 绝对路径；附加目录必须是目标机上的绝对路径。 */
export function isAbsoluteTargetPath(value: string): boolean {
  return ABSOLUTE_PATH.test(value)
}

/** 去掉尾部分隔符，根目录本身保留。 */
export function trimTargetPath(value: string): string {
  const trimmed = value.trim()
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) return `${trimmed.slice(0, 2)}\\`
  return trimmed.replace(/[\\/]+$/, '') || trimmed
}

/** 用于比较的形式：统一斜杠，Windows 风格路径忽略大小写。 */
export function targetPathKey(value: string): string {
  const trimmed = trimTargetPath(value)
  const slashed = trimmed.replace(/\\/g, '/')
  return /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.includes('\\') ? slashed.toLowerCase() : slashed
}

/**
 * 清理附加目录列表：只保留绝对路径，去掉与主项目相同的目录和重复项，并限制数量。
 * 非法输入直接丢弃，调用方按返回值显示实际生效的列表。
 */
export function sanitizeProjectExtraDirs(cwd: string, dirs: unknown): string[] {
  if (!Array.isArray(dirs)) return []
  const own = targetPathKey(cwd)
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of dirs) {
    if (typeof value !== 'string') continue
    const dir = trimTargetPath(value)
    if (!dir || !isAbsoluteTargetPath(dir)) continue
    const key = targetPathKey(dir)
    if (key === own || seen.has(key)) continue
    seen.add(key)
    result.push(dir)
    if (result.length >= MAX_PROJECT_EXTRA_DIRS) break
  }
  return result
}
