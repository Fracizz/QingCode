import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeProjectExtraDirs } from '@qn/protocol'
import { expandSkillCwds, threadCwdsOf, withExtraInstructions, withExtraSkillPrompts, withExtraWritableRoots } from './codexExtraDirs'
import { PROJECT_DIRS_FILE, ProjectExtraDirs, parseExtraDirsEntries } from './projectDirs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'qn-extra-dirs-'))
  roots.push(root)
  return root
}

describe('附加目录清理', () => {
  it('只保留绝对路径，去掉主项目本身和重复项', () => {
    expect(sanitizeProjectExtraDirs('/srv/app', ['/srv/api/', 'relative', '/srv/app', '/srv/api', 3, '/srv/web'])).toEqual(['/srv/api', '/srv/web'])
    expect(sanitizeProjectExtraDirs('D:\\code\\app', ['d:\\Code\\App\\', 'D:\\code\\api', 'd:/code/API', 'E:\\'])).toEqual(['D:\\code\\api', 'E:\\'])
    expect(sanitizeProjectExtraDirs('/a', 'not-a-list')).toEqual([])
  })

  it('旧版 SFTP 风格的 Windows 路径转为盘符路径', () => {
    expect(parseExtraDirsEntries([{ cwd: '/D:/code/app', dirs: ['/D:/code/api'] }, { dirs: ['/x'] }]))
      .toEqual([{ cwd: 'D:\\code\\app', dirs: ['D:\\code\\api'] }])
  })
})

describe('ProjectExtraDirs', () => {
  it('按 cwd 覆盖并落盘，重启后读回；空列表清除', () => {
    const root = tempRoot()
    const project = path.join(root, 'project')
    const extra = path.join(root, 'extra')
    mkdirSync(path.join(extra, '.agents', 'skills'), { recursive: true })
    const state = path.join(root, 'state')
    const dirs = new ProjectExtraDirs(state)
    dirs.set([{ cwd: project, dirs: [extra, path.join(root, 'missing')] }])
    expect(dirs.configured(project)).toEqual([extra, path.join(root, 'missing')])
    // 不存在的目录不交给 Agent。
    expect(dirs.dirsFor(project)).toEqual([extra])
    expect(dirs.skillRoots(project, ['.agents/skills', '.pi/skills'])).toEqual([path.join(extra, '.agents', 'skills')])
    expect(JSON.parse(readFileSync(path.join(state, PROJECT_DIRS_FILE), 'utf8'))).toHaveProperty('entries.0.cwd', project)
    expect(new ProjectExtraDirs(state).dirsFor(`${project}${path.sep}`)).toEqual([extra])
    dirs.set([{ cwd: project, dirs: [] }])
    expect(new ProjectExtraDirs(state).configured(project)).toEqual([])
    expect(dirs.dirsFor(undefined)).toEqual([])
  })
})

describe('Codex 附加目录纯逻辑', () => {
  it('只扩大 workspaceWrite 的可写目录', () => {
    expect(withExtraWritableRoots({ type: 'workspaceWrite', writableRoots: ['/a'] }, ['/a', '/b']))
      .toEqual({ type: 'workspaceWrite', writableRoots: ['/a', '/b'] })
    expect(withExtraWritableRoots({ type: 'workspaceWrite', writableRoots: ['/a'] }, ['/a/'])).toBeUndefined()
    expect(withExtraWritableRoots({ type: 'dangerFullAccess' }, ['/b'])).toBeUndefined()
    expect(withExtraWritableRoots({ type: 'readOnly' }, ['/b'])).toBeUndefined()
  })

  it('附加目录里的技能保留选择并补阅读提示，主项目技能不变', () => {
    const own = { type: 'skill', name: 'own', path: '/app/.agents/skills/own/SKILL.md' }
    const extra = { type: 'skill', name: 'deploy', path: '/api/.agents/skills/deploy/SKILL.md' }
    expect(withExtraSkillPrompts([own], ['/api'])).toBeUndefined()
    expect(withExtraSkillPrompts([own, extra], ['/api'])).toEqual([
      own, extra, { type: 'text', text: expect.stringContaining(extra.path), text_elements: [] },
    ])
  })

  it('技能列表追加附加目录，记录对话目录，说明拼在已有说明之后', () => {
    expect(expandSkillCwds(['/app'], () => ['/api', '/app'])).toEqual(['/app', '/api'])
    expect(expandSkillCwds(['/app'], () => [])).toBeUndefined()
    expect(threadCwdsOf({ data: [{ id: 'a', cwd: '/app' }, { id: 'b' }], thread: { id: 'c', cwd: '/c' } }))
      .toEqual([['c', '/c'], ['a', '/app']])
    expect(withExtraInstructions('own', ['/api'])).toMatch(/^own\n\n.*\n- \/api\n/s)
  })
})
