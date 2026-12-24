import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MobileSettingsInput, Project, Target } from '../shared/backendApi'
import { CONFIG_SECTIONS, type ConfigExportResult, type ConfigImportResult, type ConfigOverview } from '../shared/configTransfer'
import { backendConfig } from './config'
import { readKnownHosts, writeKnownHosts } from './hostKeys'
import { PAIRING_SECRET_ID } from './mobile/settings'
import { readProjects, writeProjects } from './projectStore'
import { registerConfigTransferMethods } from './registerConfigTransfer'
import { readImportedUsageReports, writeImportedUsageReports } from './registerUsageReports'
import { BackendRouter } from './router'
import { loadSecret, saveSecret, type SecretCipher } from './secretStore'
import { defaultAppSettings } from './settings/appSettings'
import { readAppSettings, writeAppSettings } from './settings/settingsStore'
import { readTargets, writeTargets } from './targetStore'

const cipher: SecretCipher = {
  encrypt: async (text) => Buffer.from(text).toString('base64'),
  decrypt: async (encoded) => Buffer.from(encoded, 'base64').toString('utf8'),
}
const HOST_KEY = `SHA256:${'A'.repeat(43)}`
const OTHER_KEY = `SHA256:${'B'.repeat(43)}`
const PASSWORD = 'correct horse'
const originalUserData = backendConfig.userData

let source = ''
let destination = ''
let localProject = ''
let savedMobile: MobileSettingsInput[] = []

const ssh = (id: string, host: string, extra: Partial<Extract<Target, { kind: 'ssh' }>> = {}): Target => ({
  id, kind: 'ssh', name: id, host, port: 22, username: 'dev', auth: { kind: 'password' }, ...extra,
})

const report = (totalTokens: number) => ({
  importedAt: 1,
  daily: [{ date: '2026-12-01', totalTokens, inputTokens: totalTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }],
})

function createRouter(): BackendRouter {
  const router = new BackendRouter()
  registerConfigTransferMethods(router, cipher)
  router.register('mobile.getSettings', () => ({
    enabled: true, terminalEnabled: true, port: 39000, hasPassword: true, publicAddresses: ['frp.example.com:7001'],
    lanAddresses: ['10.0.0.2:39000'], fingerprint: 'ab'.repeat(32), running: true,
  }))
  router.register('mobile.devices', () => [{ id: 'd1', name: 'Pixel', pairedAt: 1, lastSeenAt: 2, lastIp: '10.0.0.9', online: false }])
  router.register('mobile.hubStatus', () => ({ endpoint: 'hub.example.com:16003', enabled: true, connection: 'online' as const }))
  router.register('mobile.saveSettings', (params) => {
    savedMobile.push(params)
    return {
      enabled: true, port: 39000, hasPassword: true, publicAddresses: [], lanAddresses: [], fingerprint: '', running: true,
    }
  })
  return router
}

const exportFrom = (userData: string, params: Record<string, unknown> = {}) => {
  backendConfig.userData = userData
  return createRouter().invoke('config.export', { sections: [...CONFIG_SECTIONS], ...params }) as Promise<ConfigExportResult>
}
const importTo = (userData: string, text: string, params: Record<string, unknown> = {}) => {
  backendConfig.userData = userData
  return createRouter().invoke('config.import', {
    text, sections: [...CONFIG_SECTIONS], conflict: 'skip', keepTrust: false, ...params,
  }) as Promise<ConfigImportResult>
}

beforeEach(async () => {
  [source, destination, localProject] = await Promise.all(['source-', 'destination-', 'project-']
    .map((name) => mkdtemp(join(tmpdir(), `qn-config-${name}`)))) as [string, string, string]
  savedMobile = []
  await writeTargets(source, [
    ssh('ssh-a', 'a.example.com', {
      note: '生产', autoConnectOnStartup: false, agentProjects: { enabled: true, trustRoot: '/srv' },
      direct: { host: 'a.example.com', port: 47390, fingerprint: 'cd'.repeat(32), grantId: 'grant' },
    }),
    { id: 'direct-b', kind: 'direct', name: 'B', host: 'b.example.com', port: 47390, fingerprint: 'ef'.repeat(32) },
  ])
  await writeKnownHosts(source, { 'a.example.com:22': HOST_KEY })
  await writeProjects(source, [
    { id: 'p-member', targetId: 'ssh-a', name: '成员', path: '/srv/app/web', lastOpenedAt: 9, trusted: true, groupId: 'p-group' },
    { id: 'p-group', targetId: 'ssh-a', name: '组', path: '/srv/app', lastOpenedAt: 5, trusted: true, group: true },
    { id: 'p-local', targetId: 'local', name: '本机项目', path: localProject, lastOpenedAt: 3, trusted: true, hidden: true },
    { id: 'p-gone', targetId: 'local', name: '已删除', path: join(localProject, 'gone'), lastOpenedAt: 1, trusted: true },
  ])
  const settings = defaultAppSettings()
  await writeAppSettings(source, {
    ...settings,
    general: { ...settings.general, theme: 'light', globalAccessModes: { codex: 'fullAccess', claude: 'default' } },
    agents: { 'ssh-a': { codex: { enabled: true, path: '/opt/codex', promptSuggestions: true } } },
    defaultAgents: { 'ssh-a': 'claude' },
  })
  await writeImportedUsageReports(source, 'ssh-a', { claude: report(10) })
  await saveSecret('ssh-a', { password: 'ssh-secret', directToken: 'grant-token' }, { userData: source, cipher })
  await saveSecret('direct-b', { token: 'direct-token-0123456789' }, { userData: source, cipher })
  await saveSecret(PAIRING_SECRET_ID, { password: 'pair1234' }, { userData: source, cipher })
})

afterEach(async () => {
  backendConfig.userData = originalUserData
  await Promise.all([source, destination, localProject]
    .map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

describe('config.export', () => {
  it('列出各部分明细，未设口令时不带任何密码', async () => {
    const { text, overview } = await exportFrom(source, { preferences: { 'qn.locale': 'zh' } })
    expect(overview).toMatchObject({
      sections: [...CONFIG_SECTIONS], hostKeys: 1, agentTargets: 1, preferences: 1, usageReports: 1, secrets: 0,
      connections: [
        { id: 'ssh-a', address: 'dev@a.example.com:22', auth: 'password', note: '生产' },
        { id: 'direct-b', address: 'b.example.com:47390' },
      ],
      mobile: {
        enabled: true, terminalEnabled: true, port: 39000, publicAddresses: ['frp.example.com:7001'],
        devices: [{ name: 'Pixel', pairedAt: 1, lastSeenAt: 2 }], hub: { endpoint: 'hub.example.com:16003', enabled: true },
      },
    })
    expect(overview.projects).toHaveLength(4)
    for (const secret of ['ssh-secret', 'grant-token', 'direct-token', 'pair1234', '"grantId"', '10.0.0.9']) expect(text).not.toContain(secret)
    expect(JSON.parse(text)).not.toHaveProperty('secrets')
  })

  it('密码只以密文写入，并拒绝过短的口令', async () => {
    const { text, overview } = await exportFrom(source, { password: PASSWORD })
    expect(overview.secrets).toBe(3)
    for (const secret of ['ssh-secret', 'grant-token', 'direct-token', 'pair1234', PASSWORD]) expect(text).not.toContain(secret)
    await expect(exportFrom(source, { password: 'short' })).rejects.toThrow('加密口令至少 8 个字符')
  })

  it('只导出所选内容', async () => {
    const { text } = await exportFrom(source, { sections: ['projects'], password: PASSWORD })
    expect(Object.keys(JSON.parse(text) as object)).toEqual(['format', 'version', 'exportedAt', 'appVersion', 'platform', 'computer', 'projects'])
    await expect(exportFrom(source, { sections: [] })).rejects.toThrow('请至少选择一项要导出的内容')
  })
})

describe('config.export 挑选连接和项目', () => {
  it('未选连接的地址、指纹、密码、设置和报表都不写入文件', async () => {
    const { text, overview } = await exportFrom(source, {
      connectionIds: ['direct-b'], projectIds: ['p-local'], password: PASSWORD,
    })
    expect(overview).toMatchObject({ hostKeys: 0, agentTargets: 0, usageReports: 0, secrets: 2 })
    expect(overview.connections.map(({ id }) => id)).toEqual(['direct-b'])
    expect(overview.projects.map(({ id }) => id)).toEqual(['p-local'])
    for (const hidden of ['ssh-a', 'a.example.com:22', '/srv/app']) expect(text).not.toContain(hidden)
    expect(await importTo(destination, text, { password: PASSWORD })).toMatchObject({
      connections: { added: 1 }, projects: { added: 1 }, secrets: 2, skipped: [],
    })
  })

  it('所选连接的指纹、设置、报表和项目一起导出', async () => {
    await writeKnownHosts(source, { 'a.example.com:22': HOST_KEY, 'other.example.com:22': OTHER_KEY })
    const { overview, text } = await exportFrom(source, { connectionIds: ['ssh-a'], projectIds: ['p-member', 'p-group'] })
    expect(overview).toMatchObject({ hostKeys: 1, agentTargets: 1, usageReports: 1 })
    expect(text).not.toContain('other.example.com')
    expect((await importTo(destination, text)).projects.added).toBe(2)
  })
})

describe('config.import', () => {
  it('在新电脑上恢复全部内容，默认不沿用信任与权限', async () => {
    const { text } = await exportFrom(source, { password: PASSWORD, preferences: { 'qn.locale': 'en' } })
    const result = await importTo(destination, text, { password: PASSWORD })

    expect(result).toMatchObject({
      connections: { added: 2, updated: 0, kept: 0 }, projects: { added: 3, updated: 0, kept: 0 },
      usage: { added: 1 }, hostKeys: 1, secrets: 3, applied: ['settings', 'mobile'], preferences: { 'qn.locale': 'en' },
    })
    expect(result.skipped).toEqual([{ kind: 'projects', name: join(localProject, 'gone'), reason: '这台电脑上没有此目录' }])

    const target = (await readTargets(destination)).find(({ id }) => id === 'ssh-a')
    expect(target).toMatchObject({ note: '生产', autoConnectOnStartup: false })
    expect(target).not.toHaveProperty('direct')
    expect(target).not.toHaveProperty('agentProjects')
    expect(await readKnownHosts(destination)).toEqual({ 'a.example.com:22': HOST_KEY })
    expect(await loadSecret('ssh-a', { userData: destination, cipher })).toEqual({ password: 'ssh-secret' })
    expect(await loadSecret('direct-b', { userData: destination, cipher })).toEqual({ token: 'direct-token-0123456789' })

    const projects = await readProjects(destination)
    expect(projects.every(({ trusted }) => !trusted)).toBe(true)
    expect(projects.find(({ id }) => id === 'p-member')?.groupId).toBe('p-group')
    expect(projects.find(({ id }) => id === 'p-local')?.hidden).toBe(true)

    const settings = await readAppSettings(destination)
    expect(settings.general).toMatchObject({ theme: 'light', globalAccessModes: { codex: 'default', claude: 'default' } })
    expect(settings.agents['ssh-a']?.codex).toEqual({ enabled: true, promptSuggestions: true })
    expect(settings.defaultAgents['ssh-a']).toBe('claude')
    expect((await readImportedUsageReports(destination, 'ssh-a')).claude).toEqual(report(10))
    expect(savedMobile).toEqual([{
      enabled: true, terminalEnabled: true, webOrigin: '', webHttpEnabled: false, port: 39000,
      publicAddresses: ['frp.example.com:7001'], password: 'pair1234',
    }])
  })

  it('选择沿用后恢复信任、默认权限、程序路径和项目管理授权', async () => {
    const { text } = await exportFrom(source)
    await importTo(destination, text, { keepTrust: true })
    expect((await readProjects(destination)).every(({ trusted }) => trusted)).toBe(true)
    const settings = await readAppSettings(destination)
    expect(settings.general.globalAccessModes.codex).toBe('fullAccess')
    expect(settings.agents['ssh-a']?.codex?.path).toBe('/opt/codex')
    expect((await readTargets(destination)).find(({ id }) => id === 'ssh-a')).toMatchObject({ agentProjects: { enabled: true, trustRoot: '/srv' } })
  })

  it('已添加过同一主机时对应到现有连接，项目和设置随之换算，重复导入不产生重复记录', async () => {
    await writeTargets(destination, [ssh('ssh-mine', 'A.example.com', { name: '我的主机' })])
    await writeKnownHosts(destination, { 'a.example.com:22': OTHER_KEY })
    const { text } = await exportFrom(source)
    const first = await importTo(destination, text)
    expect(first.connections).toEqual({ added: 1, updated: 0, kept: 1 })
    expect(first.targetIds['ssh-a']).toBe('ssh-mine')
    expect(first.skipped).toContainEqual({ kind: 'hostKey', name: 'a.example.com:22', reason: '指纹与已保存的不同，已保留现有指纹' })
    expect(await readKnownHosts(destination)).toEqual({ 'a.example.com:22': OTHER_KEY })
    expect((await readAppSettings(destination)).defaultAgents).toEqual({ 'ssh-mine': 'claude' })
    const projects = await readProjects(destination)
    expect(projects.filter(({ targetId }) => targetId === 'ssh-mine')).toHaveLength(2)

    const second = await importTo(destination, text)
    expect(second.connections).toEqual({ added: 0, updated: 0, kept: 2 })
    expect(second.projects).toEqual({ added: 0, updated: 0, kept: 3 })
    expect(await readProjects(destination)).toEqual(projects)
  })

  it('保留现有时不改动已有记录；覆盖时更新内容，但保留启用状态、直连加速和已有信任', async () => {
    const direct = { host: 'a.example.com', port: 47390, fingerprint: '12'.repeat(32), grantId: 'mine' }
    const existing: Project = { id: 'mine', targetId: 'ssh-a', name: '旧名', path: '/srv/app', lastOpenedAt: 50, trusted: true }
    await writeTargets(destination, [ssh('ssh-a', 'old.example.com', { name: '旧连接', enabled: false, direct })])
    await writeProjects(destination, [existing])
    await saveSecret('ssh-a', { password: 'mine', directToken: 'my-grant' }, { userData: destination, cipher })
    const { text } = await exportFrom(source, { password: PASSWORD })

    await importTo(destination, text, { password: PASSWORD })
    expect((await readTargets(destination))[1]).toMatchObject({ name: '旧连接', host: 'old.example.com' })
    expect((await readProjects(destination)).find(({ id }) => id === 'mine')).toEqual(existing)
    expect(await loadSecret('ssh-a', { userData: destination, cipher })).toEqual({ password: 'mine', directToken: 'my-grant' })

    await importTo(destination, text, { password: PASSWORD, conflict: 'replace' })
    expect((await readTargets(destination))[1]).toMatchObject({ name: 'ssh-a', host: 'a.example.com', enabled: false, direct })
    const projects = await readProjects(destination)
    expect(projects.find(({ id }) => id === 'mine')).toMatchObject({ name: '组', group: true, trusted: true, lastOpenedAt: 50 })
    expect(projects.find(({ path }) => path === '/srv/app/web')?.groupId).toBe('mine')
    expect(await loadSecret('ssh-a', { userData: destination, cipher })).toEqual({ password: 'ssh-secret', directToken: 'my-grant' })
  })

  it('口令错误或连接地址被改动时拒绝解密，且不写入任何内容', async () => {
    const { text } = await exportFrom(source, { password: PASSWORD })
    await expect(importTo(destination, text, { password: 'wrong password' })).rejects.toMatchObject({ code: 'config_password' })
    const tampered = text.replace('"host": "a.example.com"', '"host": "evil.example.com"')
    expect(tampered).not.toBe(text)
    await expect(importTo(destination, tampered, { password: PASSWORD })).rejects.toMatchObject({ code: 'config_password' })
    expect(await readTargets(destination)).toHaveLength(1)
    expect(savedMobile).toEqual([])
  })

  it('连接 id 不合规时换新，不会覆盖密码库中的其他记录', async () => {
    await saveSecret(PAIRING_SECRET_ID, { password: 'mine1234' }, { userData: destination, cipher })
    await writeTargets(source, [ssh(PAIRING_SECRET_ID, 'a.example.com')])
    const { text } = await exportFrom(source, { sections: ['connections'], password: PASSWORD })
    const { targetIds } = await importTo(destination, text, { password: PASSWORD })
    expect(targetIds[PAIRING_SECRET_ID]).toMatch(/^ssh-/)
    expect(await loadSecret(PAIRING_SECRET_ID, { userData: destination, cipher })).toEqual({ password: 'mine1234' })
  })

  it('缺少所属连接的项目跳过并说明原因', async () => {
    const { text } = await exportFrom(source, { sections: ['projects'] })
    const result = await importTo(destination, text)
    expect(result.projects.added).toBe(1)
    expect(result.skipped.filter(({ reason }) => reason === '所属连接不存在，请同时导入连接')).toHaveLength(2)
  })
})

describe('config.describe', () => {
  it('预览标出已存在的连接和项目，不写入数据', async () => {
    const { text } = await exportFrom(source, { password: PASSWORD })
    await writeTargets(destination, [ssh('ssh-mine', 'a.example.com')])
    await writeProjects(destination, [{ id: 'x', targetId: 'ssh-mine', name: 'x', path: '/srv/app', lastOpenedAt: 0, trusted: false }])
    backendConfig.userData = destination
    const overview = await createRouter().invoke('config.describe', { text }) as ConfigOverview
    expect(overview.secrets).toBe(3)
    expect(overview.connections.map(({ exists }) => exists)).toEqual([true, false])
    expect(overview.projects.filter(({ exists }) => exists).map(({ path }) => path)).toEqual(['/srv/app'])
    expect(await readTargets(destination)).toHaveLength(2)
  })

  it('省略文件时列出当前配置和可导出的密码数', async () => {
    backendConfig.userData = source
    const overview = await createRouter().invoke('config.describe', { preferences: { 'qn.locale': 'zh' } }) as ConfigOverview
    expect(overview).toMatchObject({ secrets: 3, preferences: 1, sections: [...CONFIG_SECTIONS] })
  })

  it.each([
    ['不是 JSON', 'hello', '这不是 QingCode Next 配置文件'],
    ['其他 JSON', '{"a":1}', '这不是 QingCode Next 配置文件'],
    ['更高版本', '{"format":"qingcode-next-config","version":2}', '配置文件来自其他版本，请升级 QingCode Next 后重试'],
  ])('%s：给出明确错误', async (_name, text, message) => {
    backendConfig.userData = destination
    await expect(createRouter().invoke('config.describe', { text })).rejects.toThrow(message)
  })
})
