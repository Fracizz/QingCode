import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ClaudeAgentsSkills, projectSkillDirs, scanAgentsSkills } from './agentsSkills'

const VERSION = '2.1.356'
let base: string
let home: string
let repo: string
let root: string

async function skill(dir: string, folder: string, name = folder): Promise<string> {
  const path = join(dir, folder)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: ${folder} 说明\n---\n正文\n`)
  return path
}

beforeEach(async () => {
  base = realpathSync.native(await mkdtemp(join(tmpdir(), 'qn-agents-skills-')))
  home = join(base, 'home')
  repo = join(base, 'repo')
  root = join(base, 'state')
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(join(repo, 'packages', 'app'), { recursive: true })
})

afterEach(() => rm(base, { recursive: true, force: true }))

describe('.agents 技能', () => {
  it('在仓库里逐级找到根目录，不在仓库里只看当前目录', () => {
    expect(projectSkillDirs(join(repo, 'packages', 'app'))).toEqual([join(repo, 'packages', 'app'), join(repo, 'packages'), repo])
    expect(projectSkillDirs('/a/b', () => false)).toEqual(['/a/b'])
  })

  it('项目优先于用户级，.claude 里已有的同名技能不重复', async () => {
    await skill(join(repo, '.agents', 'skills'), 'deploy')
    await skill(join(repo, '.agents', 'skills'), 'review')
    await skill(join(repo, 'packages', 'app', '.claude', 'skills'), 'review')
    await skill(join(home, '.agents', 'skills'), 'deploy')
    await skill(join(home, '.agents', 'skills'), 'notes', 'My Notes')
    const extra = join(base, 'extra')
    await skill(join(extra, '.agents', 'skills'), 'api')

    const found = await scanAgentsSkills(join(repo, 'packages', 'app'), home, [extra])
    expect(found.map(({ name, scope }) => [name, scope])).toEqual([
      ['agents:deploy', 'repo'], ['agents:api', 'repo'], ['agents:notes', 'user'],
    ])
  })

  it('插件目录只含清单和技能链接，内容相同时复用', async () => {
    const target = await skill(join(repo, '.agents', 'skills'), 'deploy')
    // 其他工具放在 .agents 里的 hooks 不能交给 Claude。
    await mkdir(join(repo, '.agents', 'hooks'), { recursive: true })
    await writeFile(join(repo, '.agents', 'hooks', 'hooks.json'), '{}')
    const agents = new ClaudeAgentsSkills(root, home)

    const [first, second] = await Promise.all([agents.plugin(VERSION, repo), agents.plugin(VERSION, repo)])
    expect(first?.dir).toBe(second?.dir)
    expect(readdirSync(root)).toHaveLength(1)
    expect(readdirSync(first!.dir).sort()).toEqual(['.claude-plugin', 'skills'])
    expect(JSON.parse(readFileSync(join(first!.dir, '.claude-plugin', 'plugin.json'), 'utf8'))).toMatchObject({ name: 'agents' })
    expect(realpathSync.native(join(first!.dir, 'skills', 'deploy'))).toBe(target)

    await skill(join(repo, '.agents', 'skills'), 'check')
    expect((await agents.plugin(VERSION, repo))?.dir).not.toBe(first?.dir)
    expect(existsSync(first!.dir)).toBe(true)
  })

  it('没有技能、版本过低或未知时不启用', async () => {
    const agents = new ClaudeAgentsSkills(root, home)
    expect(await agents.plugin(VERSION, repo)).toBeUndefined()
    expect(await agents.hasProjectSkills(repo)).toBe(false)
    await skill(join(repo, '.agents', 'skills'), 'deploy')
    expect(await agents.plugin('2.1.300', repo)).toBeUndefined()
    expect(await agents.plugin(undefined, repo)).toBeUndefined()
    expect(await agents.hasProjectSkills(join(repo, 'packages', 'app'))).toBe(true)
  })
})
