/** pi 会话套用项目附加目录：用官方 --skill 加载其中的技能，用 --append-system-prompt 说明目录用途。 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { quoteCmdToken } from '../codexHost'
import { EXTRA_SKILL_FOLDERS, extraDirsInstructions, type ProjectExtraDirs } from '../projectDirs'

/** 纯逻辑：拼 pi 启动参数。经 cmd 启动时逐个加引号，含不安全字符的路径跳过，不让整个会话启动失败。 */
export function piExtraDirArgs(input: { skillRoots: readonly string[]; noteFile?: string; shell: boolean }): string[] {
  const quote = (value: string): string | undefined => {
    if (!input.shell) return value
    try {
      return quoteCmdToken(value)
    } catch {
      return undefined
    }
  }
  const args: string[] = []
  for (const root of input.skillRoots) {
    const quoted = quote(root)
    if (quoted) args.push('--skill', quoted)
  }
  const note = input.noteFile ? quote(input.noteFile) : undefined
  if (note) args.push('--append-system-prompt', note)
  return args
}

/** 按目录列表写一份说明文件，内容相同的会话共用同一个文件。 */
function writeNote(stateDir: string, dirs: readonly string[]): string {
  const dir = path.resolve(stateDir, 'pi', 'extra-dirs')
  const file = path.join(dir, `${createHash('sha256').update(dirs.join('\n')).digest('hex').slice(0, 16)}.md`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, `${extraDirsInstructions(dirs)}\n`, { mode: 0o600 })
  return file
}

export function piExtraDirsLaunchArgs(
  extraDirs: ProjectExtraDirs | undefined, cwd: string, stateDir: string | undefined, shell: boolean, log: (message: string) => void,
): string[] {
  const dirs = extraDirs?.dirsFor(cwd) ?? []
  if (!extraDirs || dirs.length === 0) return []
  let noteFile: string | undefined
  if (stateDir) {
    try {
      noteFile = writeNote(stateDir, dirs)
    } catch {
      log('pi 附加目录说明写入失败') // i18n-ignore: 仅进日志
    }
  }
  return piExtraDirArgs({ skillRoots: extraDirs.skillRoots(cwd, EXTRA_SKILL_FOLDERS.pi), noteFile, shell })
}
