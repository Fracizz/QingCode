import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatement } from '@qn/protocol'
import type { AutostartHost } from './autostart'
import { accountIdOf, generateAccountKeyPair, newAccountMemberId, signAccountStatement } from './crypto'
import { NodeService, type NodeSession } from './service'
import type { GatewaySupervisorOptions } from './supervisor'

const ipc: NodeSession = { id: 1, origin: 'ipc' }
const direct: NodeSession = { id: 2, origin: 'direct' }
const account = generateAccountKeyPair()
const accountId = accountIdOf(account.publicKey)
const memberId = newAccountMemberId()

const revoke = (id: string): AccountStatement =>
  signAccountStatement(account.privateKey, { v: 1, account: accountId, type: 'revoke', id, seq: Date.now() })

let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-node-service-')) })
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(root, { recursive: true, force: true })
})

function setup() {
  const commands: string[] = []
  const host: AutostartHost = {
    platform: 'win32', home: path.join(root, 'home'), env: {},
    async run(command, args) {
      commands.push([command, ...args].join(' '))
      return { code: 0, stdout: '' }
    },
  }
  let gateway!: GatewaySupervisorOptions
  const sent: Array<{ client: number; name: string; payload: unknown }> = []
  const closed: string[] = []
  const pauseProjectSchedules = vi.fn()
  const service = new NodeService({
    pauseProjectSchedules,
    stateDir: root, customStateDir: true, runDir: root, script: '/qn-server.cjs', autostartHost: host,
    log() {}, broadcast() {},
    send: (client, name, payload) => { sent.push({ client, name, payload }); return true },
    closeSessions: (match) => { if (match('member-x')) closed.push('member-x') },
    createSupervisor: (options) => {
      gateway = options
      return {
        start: () => queueMicrotask(() => options.state({ running: true, hub: 'online', lan: ['10.0.0.2:47391'], port: 47391 })),
        stop: async () => undefined, dispose() {}, send() {},
      }
    },
  })
  const enable = (extra: object = {}) => service.handle('node.enable', {
    accountPublicKey: account.publicKey, memberId, name: 'node', secret: 'x'.repeat(32), statements: [], autostart: false,
    hub: { host: '127.0.0.1', port: 1, fingerprint: 'a'.repeat(64) },
    device: { id: 'device', host: 'device.127.0.0.1.qnhub.invalid', port: 1 }, ...extra,
  }, ipc)
  const enroll = () => gateway.request({ method: 'enroll', params: { request: { code: 'c', kind: 'phone', name: 'p', publicKey: 'k' } } })
  return { service, pauseProjectSchedules, enable, enroll, commands, sent, closed, gateway: () => gateway }
}

describe('NodeService', () => {
  it('启用、状态、自启开关与停用', async () => {
    const node = setup()
    expect(await node.service.status()).toMatchObject({ enabled: false, hub: 'disabled', lan: [] })
    expect(node.service.enabled).toBe(false)
    expect(await node.enable({ autostart: true })).toMatchObject({
      enabled: true, running: true, hub: 'online', accountId, memberId, autostart: true,
    })
    expect(node.commands.some((line) => line.includes(' add HKCU'))).toBe(true)
    expect(await node.service.handle('node.autostart', { enabled: false }, ipc)).toMatchObject({ autostart: false })
    node.commands.length = 0
    expect(await node.service.handle('node.disable', undefined, ipc)).toMatchObject({ enabled: false, hub: 'disabled' })
    expect(fs.existsSync(path.join(root, 'node', 'config.json'))).toBe(false)
  })

  it('直连会话只能读状态和项目', async () => {
    const node = setup()
    await node.enable()
    for (const method of ['node.enable', 'node.disable', 'node.prefs.put', 'node.roster.merge', 'node.enroll.listen']) {
      await expect(node.service.handle(method, {}, direct), method).rejects.toMatchObject({ code: 'forbidden' })
    }
    await expect(node.service.handle('node.status', undefined, { id: 3, origin: 'agent' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(await node.service.handle('node.status', undefined, direct)).toMatchObject({ enabled: true })
    expect(await node.service.handle('node.projects.list', undefined, direct)).toEqual({ projects: [] })
  })

  it('节点网关只操作已显示的原项目，移除后保留同步记录，重新添加后清除', async () => {
    const { service, pauseProjectSchedules } = setup()
    const add = (trusted: boolean) => service.handle('node.projects.apply', {
      ops: [{ op: 'upsert', project: { path: '/demo', trusted } }],
    }, ipc)
    const { projects: [project] } = await add(true) as { projects: [{ id: string; path: string }] }
    const input = { ...project, action: 'remove' }
    await expect(service.handle('node.projects.manage', input, direct)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(service.handle('node.projects.manage', { ...input, path: '/other' }, ipc)).rejects.toMatchObject({ code: 'not_found' })
    expect(pauseProjectSchedules).not.toHaveBeenCalled()
    await service.handle('node.projects.manage', input, ipc)
    expect(pauseProjectSchedules).toHaveBeenCalledWith('/demo')
    expect(await service.handle('node.projects.list', undefined, direct)).toEqual({ projects: [] })
    expect(await service.handle('node.projects.list', { knownPaths: ['/demo', '/other'] }, direct))
      .toEqual({ projects: [], removedByMobile: ['/demo'] })
    const fresh = await add(false)
    expect(await service.handle('node.projects.list', undefined, ipc)).toEqual(fresh)
    await expect(service.handle('node.projects.manage', input, ipc)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('直连授权只发给电脑成员，撤销后失效', async () => {
    const node = setup()
    await node.enable()
    const phone = newAccountMemberId()
    await expect(node.gateway().request({ method: 'grant', params: { memberId: phone } })).rejects.toMatchObject({ code: 'forbidden' })
    const { token } = await node.gateway().request({ method: 'grant', params: { memberId: 'root' } }) as { token: string }
    expect(node.service.matchGrant(token)).toBe('root')
    expect(node.service.matchGrant(`${token}x`)).toBeNull()
  })

  it('加入请求只交给声明监听的会话', async () => {
    const node = setup()
    await node.enable()
    await expect(node.enroll()).rejects.toMatchObject({ code: 'forbidden' })
    await node.service.handle('node.enroll.listen', undefined, ipc)
    // 名单里没有的成员领不到账户密钥，请求不会送到桌面。
    await expect(node.gateway().request({ method: 'enroll', params: { request: { kind: 'key', memberId: 'f'.repeat(32) } } }))
      .rejects.toMatchObject({ code: 'forbidden' })
    expect(node.sent).toHaveLength(0)
    const pending = node.enroll()
    await vi.waitFor(() => expect(node.sent).toHaveLength(1))
    const { id } = node.sent[0]!.payload as { id: string }
    await expect(node.service.handle('node.enroll.reply', { id, ok: true, result: 1 }, { id: 9, origin: 'ipc' }))
      .rejects.toMatchObject({ code: 'not_found' })
    await node.service.handle('node.enroll.reply', { id, ok: true, result: { done: true } }, ipc)
    await expect(pending).resolves.toEqual({ done: true })
    node.service.clientClosed(ipc.id)
    await expect(node.enroll()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('加入请求 30 秒无回复即失败', async () => {
    const node = setup()
    await node.enable()
    await node.service.handle('node.enroll.listen', undefined, ipc)
    vi.useFakeTimers()
    const pending = expect(node.enroll()).rejects.toMatchObject({ code: 'unavailable' })
    await vi.advanceTimersByTimeAsync(30_000)
    await pending
  })

  it('节点自身被撤销后停用并拒绝再次启用', async () => {
    const node = setup()
    await node.enable({ autostart: true })
    await node.service.handle('node.roster.merge', { statements: [revoke(memberId)] }, ipc)
    await vi.waitFor(async () => expect(await node.service.status())
      .toMatchObject({ enabled: false, running: false, hub: 'revoked', autostart: false }), { timeout: 3_000 })
    expect(node.service.enabled).toBe(false)
    await expect(node.enable()).rejects.toMatchObject({ code: 'forbidden' })
  })
})
