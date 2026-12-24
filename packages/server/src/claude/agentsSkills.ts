/**
 * Codex 和 pi 会自己读取 `.agents/skills`，Claude CLI 只读 `.claude/skills`。
 * 这里把 `.agents/skills` 里的技能组成一个只含链接的本地插件，经官方 `--plugin-dir` / SDK `plugins` 交给 Claude。
 * 不直接把 `.agents` 当插件目录：其中可能有 hooks、commands 等其他工具的文件，会被 Claude 一并加载。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AGENT_CAPABILITIES } from '@qn/protocol'
import { claudeVersionReaches } from '../terminal/claudeHookStatus'
import { scanSkillDirs, scanSkills, type SkillEntry } from './skills'

/** 插件名即技能前缀：/agents:技能名。始终用带前缀的名称，避免与内置命令或 .claude 里的技能重名。 */
const PLUGIN_NAME = 'agents'
const SIMPLE_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/

export interface AgentsSkillPlugin {
  dir: string
  skills: SkillEntry[]
}

/** 从 cwd 逐级向上到 Git 仓库根；不在仓库里时只看 cwd，避免读到无关的上级目录。 */
export function projectSkillDirs(cwd: string, exists: (path: string) => boolean = existsSync): string[] {
  const dirs: string[] = []
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.push(dir)
    if (exists(join(dir, '.git'))) return dirs
    if (dirname(dir) === dir) return [cwd]
  }
}

/** 项目优先，其次附加目录，最后用户级；与 .claude 里同名的技能不再重复交给 Claude。 */
export async function scanAgentsSkills(cwd: string, home: string, extraDirs: readonly string[] = [], configDir?: string): Promise<SkillEntry[]> {
  const found: SkillEntry[] = []
  for (const dir of [...projectSkillDirs(cwd), ...extraDirs]) await scanSkillDirs(join(dir, '.agents', 'skills'), 'repo', found, [])
  await scanSkillDirs(join(home, '.agents', 'skills'), 'user', found, [])
  if (!found.length) return []
  const native = await scanSkills(cwd, home, extraDirs, configDir)
  const names = new Set(native.skills.map(({ name }) => name))
  const folders = new Set<string>()
  return found.flatMap((entry) => {
    const folder = basename(dirname(entry.path))
    const name = SIMPLE_NAME.test(entry.name) ? entry.name : folder
    // 链接以目录名为名，忽略大小写去重，兼容 Windows 和 macOS。
    if (!SIMPLE_NAME.test(name) || names.has(name) || folders.has(folder.toLowerCase())) return []
    names.add(name)
    folders.add(folder.toLowerCase())
    return [{ ...entry, name: `${PLUGIN_NAME}:${name}` }]
  })
}

export class ClaudeAgentsSkills {
  constructor(
    private readonly root: string = join(homedir(), '.qingcode', 'claude-agents-skills'),
    private readonly home: string = homedir(),
  ) {}

  /** 没有可用技能、CLI 版本不够或写入失败时返回 undefined，不影响启动 Claude。 */
  async plugin(version: string | undefined, cwd: string, extraDirs: readonly string[] = [], configDir?: string): Promise<AgentsSkillPlugin | undefined> {
    const since = AGENT_CAPABILITIES.claude.agentsSkillsSince
    if (!since || claudeVersionReaches(version, since) !== true) return undefined
    try {
      const skills = await scanAgentsSkills(cwd, this.home, extraDirs, configDir)
      return skills.length ? { dir: await this.write(skills), skills } : undefined
    } catch {
      return undefined
    }
  }

  /** 项目自身（含上级到仓库根）是否带有 .agents 技能。 */
  async hasProjectSkills(cwd: string): Promise<boolean> {
    const found: SkillEntry[] = []
    for (const dir of projectSkillDirs(cwd)) await scanSkillDirs(join(dir, '.agents', 'skills'), 'repo', found, []).catch(() => undefined)
    return found.length > 0
  }

  /** 按链接目标命名目录，写好后不再改动，正在运行的 CLI 不受其他会话影响。 */
  private async write(skills: readonly SkillEntry[]): Promise<string> {
    const targets = skills.map(({ path }) => dirname(path)).sort()
    const dir = join(this.root, createHash('sha256').update(targets.join('\n')).digest('hex').slice(0, 16))
    // 目标删除后重新创建时链接仍然有效，只需确认目录完整写入过。
    if (await stat(dir).then(() => true, () => false)) return dir
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const temp = join(this.root, `.tmp-${randomUUID()}`)
    try {
      await mkdir(join(temp, '.claude-plugin'), { recursive: true })
      await mkdir(join(temp, 'skills'))
      await writeFile(join(temp, '.claude-plugin', 'plugin.json'),
        `${JSON.stringify({ name: PLUGIN_NAME, description: 'Skills from .agents/skills' }, null, 2)}\n`)
      // Windows 的目录联接不需要管理员权限。
      for (const target of targets) await symlink(target, join(temp, 'skills', basename(target)), 'junction')
      await rename(temp, dir)
    } catch (error) {
      // 清理时只删链接本身，不跟随到技能目录。
      for (const name of await readdir(join(temp, 'skills')).catch(() => [])) await rm(join(temp, 'skills', name), { force: true }).catch(() => undefined)
      await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      // 两个会话同时写入同一内容时，后完成的一方直接使用已有目录。
      if (await stat(dir).then(() => true, () => false)) return dir
      throw error
    }
    return dir
  }
}
