import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET } from '../shared/backendApi'
import { clearImportedUsageReports, registerUsageReportMethods } from './registerUsageReports'
import { BackendRouter } from './router'
import { writeTargets } from './targetStore'

it('按目标和 Agent 持久化，损坏文件保留旧读数并且只存汇总字段', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'qn-usage-reports-'))
  const router = new BackendRouter()
  registerUsageReportMethods(router, userData)
  const date = '2026-12-01'
  const day = { date, totalTokens: 25, inputTokens: 5, outputTokens: 4, cacheReadTokens: 15, cacheCreationTokens: 1 }
  const text = `\uFEFF${JSON.stringify({ daily: [{ ...day, modelBreakdowns: [{ extra: 'unretained' }] }] })}`
  const local = { targetId: 'local' }
  const remote = { targetId: 'ssh-remote' }
  try {
    await writeTargets(userData, [LOCAL_TARGET, {
      id: remote.targetId, name: 'Remote', kind: 'ssh', host: 'example.invalid', port: 22, username: 'user', auth: { kind: 'agent' },
    }])
    await Promise.all([
      router.invoke('usageReports.import', { ...local, agent: 'claude', text }),
      router.invoke('usageReports.import', { ...local, agent: 'codex', text }),
      router.invoke('usageReports.import', { ...remote, agent: 'pi', text }),
    ])
    await expect(router.invoke('usageReports.import', { ...local, agent: 'claude', text: '{invalid\n' })).rejects.toMatchObject({ code: 'invalid_params' })
    const reopened = new BackendRouter()
    registerUsageReportMethods(reopened, userData)
    await expect(reopened.invoke('usageReports.list', local)).resolves.toEqual({
      claude: { importedAt: expect.any(Number), daily: [day] },
      codex: { importedAt: expect.any(Number), daily: [day] },
    })
    await expect(reopened.invoke('usageReports.list', remote)).resolves.toEqual({ pi: { importedAt: expect.any(Number), daily: [day] } })
    const directory = join(userData, 'usage-reports')
    for (const name of await readdir(directory)) expect(await readFile(join(directory, name), 'utf8')).not.toContain('unretained')
    await router.invoke('usageReports.import', { ...local, agent: 'codex', text: '{"daily":[]}' })
    await reopened.invoke('usageReports.remove', { ...local, agent: 'claude' })
    await expect(router.invoke('usageReports.list', local)).resolves.toEqual({ codex: { importedAt: expect.any(Number), daily: [] } })
    await clearImportedUsageReports(userData, remote.targetId)
    await expect(router.invoke('usageReports.list', remote)).resolves.toEqual({})
    await expect(router.invoke('usageReports.import', { targetId: '../missing', agent: 'claude', text })).rejects.toMatchObject({ code: 'not_found' })
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

it('按 Agent 优先采用实时 ccusage 报表，失败时保留手动导入的数据', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'qn-usage-live-'))
  const router = new BackendRouter()
  const day = { date: '2026-12-01', totalTokens: 3, inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 }
  const report = { source: 'ccusage', readAt: Date.now(), daily: [day] }
  const read = vi.fn(async (_targetId: string, agent: string): Promise<unknown> => {
    if (agent === 'claude') return report
    if (agent === 'pi') throw Error('missing')
    return { source: 'ccusage', daily: 'invalid' }
  })
  const status = vi.fn().mockResolvedValue({ source: 'missing' })
  registerUsageReportMethods(router, userData, read, status)
  const address = { targetId: 'local' }
  try {
    const text = '{"daily":[]}'
    const claude = await router.invoke('usageReports.import', { ...address, agent: 'claude', text })
    const pi = await router.invoke('usageReports.import', { ...address, agent: 'pi', text })
    await expect(router.invoke('usageReports.list', address)).resolves.toEqual({ claude, pi })
    expect(read).not.toHaveBeenCalled()
    const codex = await router.invoke('usageReports.import', { ...address, agent: 'codex', text })
    await expect(router.invoke('usageReports.list', { ...address, preferLive: true, agent: 'codex' })).resolves.toEqual({ codex })
    expect(read).toHaveBeenCalledExactlyOnceWith('local', 'codex', undefined, false, undefined)
    read.mockResolvedValueOnce(report)
    await expect(router.invoke('usageReports.list', { ...address, preferLive: true, agent: 'codex', refresh: true, timeZone: 'Asia/Shanghai' }))
      .resolves.toEqual({ codex: report })
    expect(read).toHaveBeenLastCalledWith('local', 'codex', undefined, true, 'Asia/Shanghai')
    expect(status).not.toHaveBeenCalled()
    await router.invoke('usageReports.remove', { ...address, agent: 'codex' })
    await expect(router.invoke('usageReports.list', { ...address, preferLive: true })).resolves.toEqual({ claude: report, pi })
    expect(status).not.toHaveBeenCalled()
    await expect(router.invoke('usageReports.read', { ...address, agent: 'claude', refresh: true, timeZone: 'America/Los_Angeles' })).resolves.toEqual(report)
    expect(read).toHaveBeenLastCalledWith('local', 'claude', undefined, true, 'America/Los_Angeles')
    read.mockResolvedValue(null)
    await expect(router.invoke('usageReports.list', { ...address, preferLive: true })).resolves.toEqual({ claude, pi, ccusageMissing: true })
    expect(status).toHaveBeenCalledOnce()
    expect(status).toHaveBeenCalledWith('local')
    status.mockRejectedValue(new Error('not connected'))
    await expect(router.invoke('usageReports.list', { ...address, preferLive: true })).resolves.toEqual({ claude, pi })
    await expect(router.invoke('usageReports.list', address)).resolves.toEqual({ claude, pi })
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})
