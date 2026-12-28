import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Project } from '../shared/backendApi'
import { backendConfig } from './config'
import { router } from './index'
import { readProjects, writeProjects } from './projectStore'
import {
  normalizeTargets,
  readTargets,
  removeTarget,
  serializeTargets,
  setSshDirect,
  upsertDirectTarget,
  upsertTarget,
  writeTargets,
} from './targetStore'

const ssh = (id: string, host: string) => ({
  id,
  kind: 'ssh' as const,
  name: `${id}-name`,
  host,
  port: 22,
  username: 'root',
  auth: { kind: 'password' as const },
})

const ids = (targets: readonly { id: string }[]): string[] => targets.map((t) => t.id)

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('normalizeTargets', () => {
  it('本机永远在首位，且忽略无效条目与重复 id', () => {
    const result = normalizeTargets([
      ssh('a', '10.0.0.1'),
      { id: 'b', kind: 'ssh', name: 'x', host: 'h', port: 22, username: 'u', auth: { kind: 'password' }, password: 'secret' },
      ssh('a', '10.0.0.2'),
      { id: 'c', kind: 'ssh', name: 'x', host: 'h', port: '22', username: 'u', auth: { kind: 'agent' } },
      { id: 'local', kind: 'local', name: '伪造本机' },
      null,
    ])
    expect(ids(result)).toEqual(['local', 'a', 'b'])
    expect(result[0]).toEqual({ id: 'local', kind: 'local', name: '本机' })
    expect(result[2]).toEqual({
      id: 'b',
      kind: 'ssh',
      name: 'x',
      host: 'h',
      port: 22,
      username: 'u',
      auth: { kind: 'password' },
    })
  })

  it('非数组输入退化为只有本机', () => {
    expect(normalizeTargets({ foo: 1 })).toHaveLength(1)
  })
})

describe('serializeTargets', () => {
  it('本机只保存禁用状态，修改其他连接后仍保留且无法删除', () => {
    const local = { kind: 'local', id: 'local', name: '本机', enabled: false } as const
    const list = normalizeTargets([{ ...local, name: '伪造', password: 'secret' }])
    const added = upsertTarget(list, ssh('', 'host'), 'remote')
    const updated = setSshDirect(added.targets, 'remote', undefined)!
    const direct = upsertDirectTarget(updated.targets, {
      kind: 'direct', name: '直连', host: 'host', port: 443, fingerprint: 'a'.repeat(64),
    }, 'direct')
    const remaining = removeTarget(removeTarget(removeTarget(direct.targets, 'direct'), 'remote'), 'local')
    expect(JSON.parse(serializeTargets(remaining))).toEqual([local])
  })

  it('只写 SSH 目标，不写本机，也不带密码字段', () => {
    const withPassword = { ...ssh('a', '10.0.0.1'), password: 'never-store' }
    const text = serializeTargets([
      { id: 'local', kind: 'local', name: '本机' },
      withPassword,
    ])
    expect(text).not.toContain('never-store')
    expect(text).not.toContain('local')
    expect(JSON.parse(text)).toHaveLength(1)
  })
})

describe('upsertTarget / removeTarget', () => {
  it('新增使用生成的 id，更新按 id 原位替换', () => {
    const first = upsertTarget(normalizeTargets([]), ssh('', '10.0.0.1'), 'ssh-new')
    expect(first.target.id).toBe('ssh-new')
    expect(ids(first.targets)).toEqual(['local', 'ssh-new'])

    const updated = upsertTarget(
      first.targets,
      { ...ssh('', '10.0.0.2'), id: 'ssh-new', name: '改名' },
      'ignored'
    )
    const item = updated.targets[1]
    expect(ids(updated.targets)).toEqual(['local', 'ssh-new'])
    expect(item?.name).toBe('改名')
    expect(item?.kind === 'ssh' ? item.host : null).toBe('10.0.0.2')
  })

  it('私钥认证保留 keyPath', () => {
    const result = upsertTarget(
      normalizeTargets([]),
      { ...ssh('', '10.0.0.1'), auth: { kind: 'key', keyPath: 'C:\\keys\\id_ed25519' } },
      'ssh-key'
    )
    const item = result.targets[1]
    expect(item?.kind === 'ssh' ? item.auth : null).toEqual({
      kind: 'key',
      keyPath: 'C:\\keys\\id_ed25519',
    })
  })

  it('删除 SSH 目标时本机始终保留', () => {
    const list = upsertTarget(normalizeTargets([]), ssh('', '10.0.0.1'), 'a').targets
    expect(ids(removeTarget(list, 'a'))).toEqual(['local'])
    expect(ids(removeTarget(list, 'local'))).toEqual(['local', 'a'])
  })
})

describe('readTargets / writeTargets', () => {
  it.each([
    ssh('remote', 'host.invalid'),
    { id: 'direct', kind: 'direct' as const, name: '直连', host: 'host.invalid', port: 47390, fingerprint: 'a'.repeat(64) },
  ])('$kind 备注按字符长度校验，保存后可读回、保留和清除', async (target) => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-target-note-'))
    tempDirs.push(userData)
    const previous = backendConfig.userData
    backendConfig.userData = userData
    try {
      if (target.kind === 'direct') await writeTargets(userData, [target])
      const note = '𠮷'.repeat(200)
      const saved = await router.invoke('targets.save', { ...target, note })
      expect(saved).toEqual({ ...target, note })
      expect(await router.invoke('targets.list', undefined)).toContainEqual(expect.objectContaining({ id: target.id, note }))

      await expect(router.invoke('targets.save', { ...target, note: `${note}字` })).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(router.invoke('targets.save', { ...target, note: 123 })).rejects.toMatchObject({ code: 'invalid_params' })
      await router.invoke('targets.save', { ...target, name: '改名' })
      expect(await readTargets(userData)).toContainEqual({ ...target, name: '改名', note })

      await router.invoke('targets.save', { ...target, note: '  数据库备机\n定期维护  ' })
      expect(await readTargets(userData)).toContainEqual({ ...target, note: '数据库备机\n定期维护' })
      expect(await router.invoke('targets.save', { ...target, note: '' })).toEqual(target)
      expect(await readTargets(userData)).toContainEqual(target)
    } finally {
      backendConfig.userData = previous
    }
  })

  it('单独保存 SSH 启用状态和自动连接偏好，编辑连接后仍可读回并重新开启', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-target-auto-connect-'))
    tempDirs.push(userData)
    const previous = backendConfig.userData
    backendConfig.userData = userData
    try {
      const target = ssh('remote', 'host.invalid')
      await writeTargets(userData, [target])
      expect(await readTargets(userData)).toContainEqual(target)

      await router.invoke('target.setAutoConnectOnStartup', { id: target.id, enabled: false })
      await router.invoke('target.setEnabled', { id: target.id, enabled: false })
      await router.invoke('targets.save', { ...target, name: '新名称' })
      const edited = { ...target, name: '新名称', autoConnectOnStartup: false, enabled: false }
      expect(await readTargets(userData)).toContainEqual(edited)

      await router.invoke('target.setEnabled', { id: target.id, enabled: true })
      expect(await readTargets(userData)).toContainEqual({ ...edited, enabled: true })
      await router.invoke('target.setAutoConnectOnStartup', { id: target.id, enabled: true })
      expect(await readTargets(userData)).toContainEqual({ ...edited, autoConnectOnStartup: true, enabled: true })
    } finally {
      backendConfig.userData = previous
    }
  })

  it('通过后端并发保存及删除时，各请求都看到上一次已提交的目标', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-target-mutations-'))
    tempDirs.push(userData)
    const previous = backendConfig.userData
    backendConfig.userData = userData
    try {
      await Promise.all([
        router.invoke('targets.save', ssh('first', 'one.invalid')),
        router.invoke('targets.save', ssh('second', 'two.invalid')),
      ])
      expect(ids(await readTargets(userData))).toEqual(['local', 'first', 'second'])
      const writes = await Promise.allSettled([
        router.invoke('targets.remove', { id: 'local' }),
        router.invoke('targets.remove', { id: 'first' }),
        router.invoke('targets.save', ssh('third', 'three.invalid')),
      ])
      expect(writes.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
      expect(ids(await readTargets(userData))).toEqual(['local', 'second', 'third'])
    } finally {
      backendConfig.userData = previous
    }
  })

  it('删除连接及读取旧项目列表时清理已移除目标的登记', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-target-projects-'))
    tempDirs.push(userData)
    const previous = backendConfig.userData
    backendConfig.userData = userData
    const events: unknown[] = []
    const stop = router.onEmit((name, payload) => {
      if (name === 'target.removed') events.push(payload)
    })
    try {
      const target = ssh('remote', 'host.invalid')
      const retained = { ...ssh('disabled', 'other.invalid'), enabled: false }
      await writeTargets(userData, [target, retained])
      const keep = await Promise.all(['local', retained.id].map((targetId) =>
        router.invoke('projects.save', { targetId, path: '/project' })))
      const project = await router.invoke('projects.save', { targetId: target.id, path: '/project' }) as Project

      await router.invoke('targets.remove', { id: target.id })
      expect(events).toEqual([{ id: target.id }])
      expect(await readProjects(userData)).toEqual(expect.arrayContaining(keep))
      expect(await readProjects(userData)).toHaveLength(2)
      await expect(router.invoke('projects.save', { targetId: target.id, path: '/project' })).rejects.toMatchObject({ code: 'not_found' })

      // 模拟升级前留下的项目。损坏的目标文件不能作为清理依据。
      await writeProjects(userData, [...await readProjects(userData), project])
      await writeFile(join(userData, 'targets.json'), '{broken')
      expect(await router.invoke('projects.list', {})).toHaveLength(3)
      expect(await readProjects(userData)).toHaveLength(3)

      await writeTargets(userData, [retained])
      expect(await router.invoke('projects.list', { targetId: target.id })).toEqual([])
      expect(await readProjects(userData)).toHaveLength(2)
    } finally {
      stop()
      backendConfig.userData = previous
    }
  })

  it('落盘后可读回，缺文件与损坏文件都退回只有本机', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qn-targets-'))
    tempDirs.push(dir)
    expect(ids(await readTargets(dir))).toEqual(['local'])

    const list = upsertTarget(normalizeTargets([]), ssh('', '10.0.0.1'), 'a').targets
    await writeTargets(dir, list)
    expect(ids(await readTargets(dir))).toEqual(['local', 'a'])

    await writeFile(join(dir, 'targets.json'), '{bad json', 'utf8')
    expect(ids(await readTargets(dir))).toEqual(['local'])
  })
})

describe('setSshDirect', () => {
  const direct = { host: '10.0.0.5', port: 47390, fingerprint: 'a'.repeat(64), grantId: 'g' }

  it('设置、保留（编辑表单时）与清除直连配置', () => {
    const base = normalizeTargets([ssh('a', 'h1')])
    const set = setSshDirect(base, 'a', direct)
    expect(set?.target.direct).toEqual(direct)
    // 编辑连接信息不应丢掉直连配置。
    const edited = upsertTarget(set?.targets ?? [], { id: 'a', name: 'n', host: 'h2', port: 22, username: 'r', auth: { kind: 'agent' } }, 'x')
    expect(edited.target.direct).toEqual(direct)
    // 落盘再读回仍在。
    expect(normalizeTargets(JSON.parse(serializeTargets(edited.targets)))[1]).toMatchObject({ direct })
    const cleared = setSshDirect(edited.targets, 'a', undefined)
    expect(cleared?.target.direct).toBeUndefined()
    expect(setSshDirect(base, 'missing', direct)).toBeNull()
  })

  it('丢弃格式不对的直连配置', () => {
    const [, parsed] = normalizeTargets([{ ...ssh('a', 'h'), direct: { host: 'x', port: 1, fingerprint: 'bad', grantId: 'g' } }])
    expect(parsed).not.toHaveProperty('direct')
  })
})
