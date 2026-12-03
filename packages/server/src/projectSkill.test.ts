import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { installProjectSkill } from './projectSkill'

it('在各 Agent 的公开目录安装 Skill，备份旧版后覆盖并复用同版本', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qn-project-skill-'))
  try {
    const expected = await readFile(new URL('../../../skills/qingcode-cli/SKILL.md', import.meta.url), 'utf8')
    const customPiDirectory = join(home, 'pi-profile')
    for (const [agent, root, piDirectory] of [
      ['codex', join(home, '.agents'), ''],
      ['claude', join(home, '.claude'), ''],
      ['pi', join(home, '.pi', 'agent'), ''],
      ['pi', customPiDirectory, customPiDirectory],
    ] as const) {
      const folder = join(root, 'skills', 'qingcode-cli')
      const path = join(folder, 'SKILL.md')
      await expect(installProjectSkill(agent, home, piDirectory)).resolves.toEqual({ status: 'ready', path })
      expect(await readFile(path, 'utf8')).toBe(expected.replace(/\r\n/g, '\n'))

      const previous = Buffer.from('---\r\nname: qingcode-cli\r\n---\r\nlegacy instructions\r\n')
      await writeFile(path, previous)
      const [updated, concurrent] = await Promise.all([
        installProjectSkill(agent, home, piDirectory),
        installProjectSkill(agent, home, piDirectory),
      ])
      expect(updated).toMatchObject({ status: 'updated', path })
      expect(concurrent).toEqual(updated)
      expect(await readFile(path, 'utf8')).toBe(expected.replace(/\r\n/g, '\n'))

      await expect(installProjectSkill(agent, home, piDirectory)).resolves.toEqual({ status: 'present', path })
      const files = (await readdir(folder)).sort()
      expect(files).toEqual(['SKILL.md', expect.stringMatching(/^SKILL\.md\.[\da-f-]+\.bak$/)])
      expect(await readFile(join(folder, files[1]!))).toEqual(previous)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('同名入口是符号链接时保留链接和原目标文件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qn-project-skill-'))
  try {
    const folder = join(home, '.agents', 'skills', 'qingcode-cli')
    const original = join(home, 'original.md')
    await mkdir(folder, { recursive: true })
    await writeFile(original, 'user-maintained')
    await symlink(original, join(folder, 'SKILL.md'))

    await expect(installProjectSkill('codex', home)).resolves.toEqual({ status: 'conflict' })
    expect(await readdir(folder)).toEqual(['SKILL.md'])
    expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe('user-maintained')
    expect(await readFile(original, 'utf8')).toBe('user-maintained')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
