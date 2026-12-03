import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { AGENT_CAPABILITIES, type AgentKind } from '@qn/protocol'

// 与仓库的公开 Skill 入口一致。命令细节由正在运行的 CLI 提供。
const PROJECT_SKILL = [
  '---',
  'name: qingcode-projects',
  'description: Manage QingCode Next project records on the desktop connected to this SSH conversation, including making remote folders visible on a paired phone.',
  '---',
  '',
  'Use the CLI prefix in the current QingCode conversation. Append `skill` to load usage for the running version, then follow its instructions.',
  'The current conversation supplies the route to its desktop. If the prefix is missing, report that the project tool is unavailable in this conversation.',
  '',
].join('\n')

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
  const folder = join(roots[agent], 'skills', 'qingcode-projects')
  const path = join(folder, 'SKILL.md')
  if (!AGENT_CAPABILITIES[agent].skills) return { status: 'unsupported' }

  await mkdir(folder, { recursive: true, mode: 0o700 })
  // 尊重用户自建目录和链接，已有同名文件不能被静默覆盖。
  if (!(await lstat(folder)).isDirectory()) return { status: 'conflict' }
  const temporary = join(folder, `.qingcode-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, PROJECT_SKILL, { flag: 'wx', mode: 0o600 })
    // 先完整写入再以排他方式发布，避免并发打开时读到半份说明。
    await link(temporary, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // 既有 Skill 归用户管理。这里只看文件类型，避免经链接读取其他内容。
    return (await lstat(path)).isFile() ? { status: 'present', path } : { status: 'conflict' }
  } finally {
    await rm(temporary, { force: true })
  }
  return { status: 'ready', path }
}
