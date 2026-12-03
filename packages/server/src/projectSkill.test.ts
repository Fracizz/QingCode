import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { installProjectSkill } from './projectSkill'

it('在各 Agent 的公开目录安装 Skill，已存在的文件保留原样', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qn-project-skill-'))
  try {
    const expected = await readFile(new URL('../../../skills/qingcode-projects/SKILL.md', import.meta.url), 'utf8')
    const customPiDirectory = join(home, 'pi-profile')
    for (const [agent, root] of [
      ['codex', join(home, '.agents')],
      ['claude', join(home, '.claude')],
      ['pi', customPiDirectory],
    ] as const) {
      const path = join(root, 'skills', 'qingcode-projects', 'SKILL.md')
      const concurrent = await Promise.all([
        installProjectSkill(agent, home, customPiDirectory),
        installProjectSkill(agent, home, customPiDirectory),
      ])
      expect(concurrent).toEqual(expect.arrayContaining([{ status: 'ready', path }, { status: 'present', path }]))
      expect(await readFile(path, 'utf8')).toBe(expected.replace(/\r\n/g, '\n'))

      await writeFile(path, 'user-maintained')
      await expect(installProjectSkill(agent, home, customPiDirectory)).resolves.toEqual({ status: 'present', path })
      expect(await readFile(path, 'utf8')).toBe('user-maintained')
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
