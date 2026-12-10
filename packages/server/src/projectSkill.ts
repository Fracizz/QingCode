import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { AGENT_CAPABILITIES, type AgentKind } from '@qn/protocol'

// 与仓库的公开 Skill 入口一致。命令细节由正在运行的 CLI 提供。
const PROJECT_SKILL_NAME = 'qingcode-cli'
const PROJECT_SKILL = [
  '---',
  `name: ${PROJECT_SKILL_NAME}`,
  'description: Manage QingCode Next project records on the desktop connected to this SSH conversation, including making remote folders visible on a paired phone.',
  '---',
  '',
  'Use the CLI prefix in the current QingCode conversation. Append `skill` to load usage for the running version, then follow its instructions.',
  'The current conversation supplies the route to its desktop. If the prefix is missing, report that the project tool is unavailable in this conversation.',
  '',
].join('\n')
const installations = new Map<string, ReturnType<typeof writeProjectSkill>>()

export async function installProjectSkill(
  agent: AgentKind,
  home = homedir(),
  piDirectory = process.env['PI_CODING_AGENT_DIR'],
) {
  const roots = {
    codex: join(home, '.agents'),
    claude: join(home, '.claude'),
    pi: piDirectory?.startsWith('~/') ? join(home, piDirectory.slice(2))
      : piDirectory && isAbsolute(piDirectory) ? piDirectory : join(home, '.pi', 'agent'),
  }
  const folder = join(roots[agent], 'skills', PROJECT_SKILL_NAME)
  const path = join(folder, 'SKILL.md')
  if (!AGENT_CAPABILITIES[agent].skills) return { status: 'unsupported' }

  const pending = installations.get(path)
  if (pending) return pending
  const installation = writeProjectSkill(folder, path).finally(() => installations.delete(path))
  installations.set(path, installation)
  return installation
}

async function writeProjectSkill(folder: string, path: string) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  // 只更新官方 Skill 安装目录里的普通文件。
  if (!(await lstat(folder)).isDirectory()) return { status: 'conflict' }
  const temporary = join(folder, `.qingcode-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, PROJECT_SKILL, { flag: 'wx', mode: 0o600 })
    try {
      // 首次安装用排他发布，已有文件先完成备份再原子替换。
      await link(temporary, path)
      return { status: 'ready', path }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!(await lstat(path)).isFile()) return { status: 'conflict' }
    const previous = await readFile(path)
    if (previous.equals(Buffer.from(PROJECT_SKILL))) return { status: 'present', path }

    const backupPath = `${path}.${randomUUID()}.bak`
    await writeFile(backupPath, previous, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
    return { status: 'updated', path, backupPath }
  } finally {
    await rm(temporary, { force: true })
  }
}
