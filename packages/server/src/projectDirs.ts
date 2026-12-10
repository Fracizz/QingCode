/**
 * 目标机上的项目附加目录。电脑端连接时按 cwd 同步，daemon 落盘保存，
 * 让桌面、手机和定时任务开启的会话都按同一份设置把附加目录交给 Agent。
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sanitizeProjectExtraDirs, targetPathKey, trimTargetPath, type ProjectExtraDirsEntry } from '@qn/protocol'
import { fromWindowsSftpPath, isPathInside } from './workspace/paths'

export const PROJECT_DIRS_FILE = 'project-dirs.json'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 解析客户端或文件里的条目；cwd 非法的条目整条丢弃。 */
export function parseExtraDirsEntries(value: unknown): ProjectExtraDirsEntry[] {
  if (!Array.isArray(value)) return []
  const result: ProjectExtraDirsEntry[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.cwd !== 'string') continue
    const cwd = trimTargetPath(fromWindowsSftpPath(item.cwd))
    if (!cwd) continue
    const dirs = Array.isArray(item.dirs)
      ? sanitizeProjectExtraDirs(cwd, item.dirs.map((dir) => typeof dir === 'string' ? fromWindowsSftpPath(dir) : dir))
      : []
    result.push({ cwd, dirs })
  }
  return result
}

/** 附加目录里各 Agent 读取技能的目录（相对附加目录）。 */
export const EXTRA_SKILL_FOLDERS = {
  codex: ['.agents/skills'],
  claude: ['.claude/skills'],
  pi: ['.agents/skills', '.pi/skills'],
} as const

/** 技能文件是否来自某个附加目录；Codex 只会自动加载 cwd 下的技能，这类技能要改为提示 Agent 先阅读。 */
export function extraDirOf(dirs: readonly string[], file: string): string | undefined {
  return dirs.find((dir) => isPathInside(dir, file))
}

/** 告诉 Agent 附加目录的用途；Codex 和 pi 不会自己发现这些目录。 */
export function extraDirsInstructions(dirs: readonly string[]): string {
  return [
    'Additional directories for this QingCode project. They are part of the same task as the working directory:',
    ...dirs.map((dir) => `- ${dir}`),
    'Use absolute paths to read or change files in them, run Git commands inside the repository they belong to,',
    'and follow the AGENTS.md or CLAUDE.md found in a directory when working there.',
    'Their skills live in .agents/skills, .claude/skills or .pi/skills under each directory: read a skill\'s SKILL.md before using it.',
  ].join('\n')
}

/** 用户选中附加目录里的 Codex 技能时，补一段文字让 Codex 先读技能文件。 */
export function extraSkillPrompt(name: string, path: string): string {
  return `Use the skill "${name}" from an additional project directory: read ${path} first and follow it for this request.`
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export class ProjectExtraDirs {
  private readonly entries = new Map<string, ProjectExtraDirsEntry>()

  constructor(private readonly stateDir?: string, private readonly log?: (message: string) => void) {
    this.load()
  }

  private get file(): string | undefined {
    return this.stateDir ? join(this.stateDir, PROJECT_DIRS_FILE) : undefined
  }

  private load(): void {
    const file = this.file
    if (!file) return
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
      for (const entry of parseExtraDirsEntries(isRecord(raw) ? raw.entries : undefined)) {
        if (entry.dirs.length > 0) this.entries.set(targetPathKey(entry.cwd), entry)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log?.('项目附加目录文件无法读取，按空设置处理') // i18n-ignore: 仅进日志
    }
  }

  private save(): void {
    const file = this.file
    if (!file) return
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify({ entries: [...this.entries.values()] }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, file)
  }

  /** 按 cwd 覆盖设置，空列表即清除；返回清理后的条目。 */
  set(value: unknown): ProjectExtraDirsEntry[] {
    const entries = parseExtraDirsEntries(value)
    let changed = false
    for (const entry of entries) {
      const key = targetPathKey(entry.cwd)
      const previous = this.entries.get(key)
      if (entry.dirs.length === 0) {
        changed = this.entries.delete(key) || changed
      } else if (!previous || JSON.stringify(previous) !== JSON.stringify(entry)) {
        this.entries.set(key, entry)
        changed = true
      }
    }
    if (changed) this.save()
    return entries
  }

  /** 已保存的附加目录，不检查是否存在。 */
  configured(cwd: string | undefined): string[] {
    if (!cwd) return []
    return this.entries.get(targetPathKey(fromWindowsSftpPath(cwd)))?.dirs ?? []
  }

  /** 会话启动时实际交给 Agent 的目录：跳过已删除或不是目录的路径，避免 Agent 因无效路径启动失败。 */
  dirsFor(cwd: string | undefined): string[] {
    return this.configured(cwd).filter(isDirectory)
  }

  /** 附加目录下某类技能目录中实际存在的那些。 */
  skillRoots(cwd: string | undefined, folders: readonly string[]): string[] {
    return this.dirsFor(cwd).flatMap((dir) => folders.map((folder) => join(dir, folder)).filter(isDirectory))
  }
}
