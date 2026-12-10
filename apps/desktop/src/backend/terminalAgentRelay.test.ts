// 桌面 backend 的 server.req 是透传：term.open 的 agent 参数与 term.list 返回的 agent 字段
// 不能被中继层裁掉，否则前端「对话 ↔ 终端互切」和接管 Agent 终端会失败。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SshTarget } from '../shared/backendApi'
import { backendConfig } from './config'
import { registerTargetMethods } from './registerTargets'
import { BackendRouter } from './router'
import { connectSshTarget } from './sshTarget'
import { writeTargets } from './targetStore'

vi.mock('./sshTarget', () => ({ connectSshTarget: vi.fn(), runRemoteServerCommands: vi.fn(), testSshTarget: vi.fn() }))
vi.mock('./directTarget', () => ({ connectDirectTarget: vi.fn() }))
vi.mock('./secretStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('./secretStore')>(), loadSecret: vi.fn(), updateSecret: vi.fn(),
}))

describe('server.req 透传终端 Agent 字段', () => {
  it('term.open 的 agent 原样转发，term.list 的 agent 原样返回', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-term-agent-relay-'))
    const original = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22,
      username: 'user', auth: { kind: 'agent' } }
    const agentInfo = { kind: 'claude', sessionId: 'session-1', fork: true }
    const request = vi.fn(async (method: string) => method === 'term.list'
      ? { terminals: [{ termId: 'term-1', cwd: '/work/demo', agent: agentInfo }] }
      : {})
    vi.mocked(connectSshTarget).mockResolvedValue({ request, codexSend: vi.fn(), close: vi.fn() } as never)
    const router = new BackendRouter()
    registerTargetMethods(router)
    try {
      await writeTargets(userData, [target])
      await router.invoke('target.connect', { id: target.id })
      const agent = { kind: 'claude', from: 'session-1', fork: true, runtime: { claudePath: '/opt/claude' } }
      await router.invoke('server.req', { targetId: target.id, method: 'term.open', params: {
        termId: 'term-1', cwd: '/work/demo', agent,
      } })
      expect(request).toHaveBeenCalledWith('term.open', expect.objectContaining({ agent }), undefined)
      const listed = await router.invoke('server.req', { targetId: target.id, method: 'term.list', params: {} })
      expect(listed).toMatchObject({ terminals: [{ termId: 'term-1', agent: agentInfo }] })
    } finally {
      await router.invoke('target.disconnect', { id: target.id })
      backendConfig.userData = original
      await rm(userData, { recursive: true, force: true })
      vi.mocked(connectSshTarget).mockReset()
    }
  })
})
