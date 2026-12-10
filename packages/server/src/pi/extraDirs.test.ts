import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProjectExtraDirs } from '../projectDirs'
import { piExtraDirArgs, piExtraDirsLaunchArgs } from './extraDirs'

describe('pi 附加目录参数', () => {
  it('经 cmd 启动时逐个加引号，跳过含不安全字符的路径', () => {
    expect(piExtraDirArgs({ skillRoots: ['/a/skills'], noteFile: '/s/note.md', shell: false }))
      .toEqual(['--skill', '/a/skills', '--append-system-prompt', '/s/note.md'])
    expect(piExtraDirArgs({ skillRoots: ['C:\\a b\\skills', 'C:\\100%\\skills'], shell: true }))
      .toEqual(['--skill', '"C:\\a b\\skills"'])
  })

  it('只加载存在的技能目录，并写入目录说明', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qn-pi-extra-'))
    try {
      const project = path.join(root, 'project')
      const extra = path.join(root, 'extra')
      mkdirSync(path.join(extra, '.pi', 'skills'), { recursive: true })
      const extraDirs = new ProjectExtraDirs()
      extraDirs.set([{ cwd: project, dirs: [extra] }])
      const args = piExtraDirsLaunchArgs(extraDirs, project, path.join(root, 'state'), false, () => {})
      expect(args.slice(0, 2)).toEqual(['--skill', path.join(extra, '.pi', 'skills')])
      expect(args[2]).toBe('--append-system-prompt')
      expect(readFileSync(args[3] as string, 'utf8')).toContain(`- ${extra}`)
      expect(piExtraDirsLaunchArgs(extraDirs, path.join(root, 'other'), path.join(root, 'state'), false, () => {})).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
