import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const isClaudeSessionId = (id: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)

function projectsDirectory(directory?: string): string {
  return path.resolve(directory ?? path.join(homedir(), '.claude'), 'projects')
}

function projectDirectory(projects: string, transcript: string): string | undefined {
  const parts = transcript.split(process.platform === 'win32' ? /[\\/]/ : '/')
  if (!path.isAbsolute(transcript) || path.extname(transcript) !== '.jsonl' || transcript.includes('\0') || parts.includes('..')) return undefined
  const relative = path.relative(projects, transcript)
  const [project, file, extra] = relative.split(path.sep)
  return !path.isAbsolute(relative) && project && project !== '..' && file && !extra
    ? path.join(projects, project) : undefined
}

async function entryInfo(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    return undefined
  }
}

/** 路径来自官方 Hook，供后来打开历史列表时复用。只在 QingCode 状态目录保存。 */
export class ClaudeTranscriptPaths {
  constructor(private readonly stateDir?: string) {}

  remember(id: string, directory: string | undefined, transcript: string): boolean {
    if (!isClaudeSessionId(id) || !projectDirectory(projectsDirectory(directory), transcript)) return false
    const file = this.file(id, directory)
    if (file) {
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fs.writeFileSync(temporary, JSON.stringify(transcript), { mode: 0o600, flag: 'wx' })
        fs.renameSync(temporary, file)
      } catch {
        // 状态目录不可写时仍可使用本次会话收到的路径。
        try { fs.rmSync(temporary, { force: true }) } catch { /* 复制操作可以继续 */ }
      }
    }
    return true
  }

  forget(id: string, directory?: string): void {
    const file = this.file(id, directory)
    if (file) {
      try { fs.rmSync(file, { force: true }) } catch { /* 下次读取会重新校验文件 */ }
    }
  }

  async resolve(id: string, directory?: string, observed?: string): Promise<string | null> {
    if (!isClaudeSessionId(id)) return null
    const projects = projectsDirectory(directory)
    try {
      if (!(await entryInfo(projects))?.isDirectory()) return null
      const transcript = observed ?? await this.read(id, directory)
      if (transcript) {
        const project = projectDirectory(projects, transcript)
        if (project && (await entryInfo(project))?.isDirectory() && (await entryInfo(transcript))?.isFile()) return transcript
      }

      // 官方布局为 projects/<目录>/<id>.jsonl，只查一级项目目录和文件属性。
      let match: string | null = null
      for (const project of await readdir(projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue
        const candidate = path.join(projects, project.name, `${id}.jsonl`)
        if (!(await entryInfo(candidate))?.isFile()) continue
        if (match) return null
        match = candidate
      }
      return match
    } catch {
      return null
    }
  }

  private async read(id: string, directory?: string): Promise<string | undefined> {
    const file = this.file(id, directory)
    if (!file) return undefined
    try {
      const value: unknown = JSON.parse(await readFile(file, 'utf8'))
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }

  private file(id: string, directory?: string): string | undefined {
    if (!this.stateDir) return undefined
    const key = createHash('sha256').update(JSON.stringify([projectsDirectory(directory), id])).digest('hex')
    return path.join(this.stateDir, 'claude-transcripts', `${key}.json`)
  }
}
