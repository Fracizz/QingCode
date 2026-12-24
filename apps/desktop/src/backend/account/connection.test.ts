import tls from 'node:tls'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FrameDecoder, encodeFrame } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DirectTarget } from '../../shared/backendApi'
import { connectDirectTarget } from '../directTarget'
import { loadOrCreateCertificate } from '../mobile/cert'
import { ServerClientError } from '../serverClient'
import { parseConfigFile } from '../configTransfer/configFile'
import { readTargets, upsertDirectTarget, writeTargets } from '../targetStore'
import { TargetManager } from '../targets'
import type { LinkHooks, TargetLink } from '../types'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function temp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qn-account-conn-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const hooks = (): LinkHooks => ({ onState: vi.fn(), onEvent: vi.fn(), onCodexRecv: vi.fn(), onClose: vi.fn() })

const nodeTarget: DirectTarget = {
  id: `node-${'1'.repeat(32)}`, kind: 'direct', name: 'build', host: 'dev1.127.0.0.1.qnhub.invalid', port: 1,
  fingerprint: 'ab'.repeat(32), node: { memberId: '1'.repeat(32) },
}

describe('账户节点连接', () => {
  it('经真实 TLS 连接：局域网不通走 Hub 地址，带 ALPN 与 SNI 并固定指纹', async () => {
    const certificate = await loadOrCreateCertificate(await temp())
    const seen: Array<{ alpn: unknown; servername: unknown; token?: unknown }> = []
    const sockets = new Set<tls.TLSSocket>()
    const server = tls.createServer({ cert: certificate.cert, key: certificate.key, ALPNProtocols: ['qn-direct'] }, (socket) => {
      sockets.add(socket)
      const entry = { alpn: socket.alpnProtocol, servername: (socket as tls.TLSSocket & { servername?: unknown }).servername, token: undefined as unknown }
      seen.push(entry)
      const decoder = new FrameDecoder()
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => {
        for (const message of decoder.push(chunk) as Array<{ t: string; token?: string }>) {
          if (message.t !== 'hello') continue
          entry.token = message.token
          socket.write(encodeFrame({ t: 'welcome', protocol: 1, serverVersion: '1.0.0', pid: 7 }))
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(resolve)
    }))
    const { port } = server.address() as { port: number }
    const link = await connectDirectTarget({
      target: { ...nodeTarget, port, fingerprint: certificate.fingerprint, node: { memberId: '1'.repeat(32), lan: ['127.0.0.1:1'] } },
      token: 'direct-token', hooks: hooks(), appVersion: 'test',
    })
    link.close()
    expect(seen).toEqual([{ alpn: 'qn-direct', servername: nodeTarget.host, token: 'direct-token' }])

    await expect(connectDirectTarget({
      target: { ...nodeTarget, port, fingerprint: 'cd'.repeat(32) }, token: 't', hooks: hooks(), appVersion: 'test',
    })).rejects.toThrow('证书指纹不符')
  })

  const link: TargetLink = { viaDirect: true, request: async () => ({}), codexSend: () => undefined, close: () => undefined }

  function manager(userData: string, saved: string | undefined, accept: (token: string) => boolean) {
    const tokens: string[] = []
    const nodeAuth = vi.fn(async () => `fresh-${nodeAuth.mock.calls.length}`)
    const instance = new TargetManager({
      userData, resourcesPath: '', electronPath: '', appVersion: 'test', emit: vi.fn(), nodeAuth,
      gate: { verify: async () => true, respond: () => true, close: () => undefined },
      loadSecret: async () => saved ? { token: saved } : null,
      createDirect: async ({ token }) => {
        tokens.push(token)
        if (!accept(token)) throw new ServerClientError('auth', 'bad token')
        return link
      },
    })
    cleanups.push(() => instance.shutdown())
    return { instance, tokens, nodeAuth }
  }

  it('没有令牌时先登录', async () => {
    const { instance, tokens, nodeAuth } = manager(await temp(), undefined, () => true)
    await instance.connect(nodeTarget, {})
    expect(tokens).toEqual(['fresh-1'])
    expect(nodeAuth).toHaveBeenCalledOnce()
    expect(instance.connectionOrigin(nodeTarget.id)).toBe('direct')
  })

  it('令牌失效时重新登录一次，仍被拒就报错', async () => {
    const retry = manager(await temp(), 'stale', (token) => token !== 'stale')
    await retry.instance.connect(nodeTarget, {})
    expect(retry.tokens).toEqual(['stale', 'fresh-1'])
    expect(retry.instance.getState(nodeTarget.id)).toBe('ready')

    const rejected = manager(await temp(), 'stale', () => false)
    await rejected.instance.connect(nodeTarget, {})
    expect(rejected.tokens).toEqual(['stale', 'fresh-1'])
    expect(rejected.nodeAuth).toHaveBeenCalledOnce()
    expect(rejected.instance.getState(nodeTarget.id)).toBe('error')
  })

  it('加入请求只交给账户服务，不广播给界面和手机', async () => {
    const emit = vi.fn()
    const onEnrollRequest = vi.fn()
    let event!: LinkHooks['onEvent']
    const instance = new TargetManager({
      userData: await temp(), resourcesPath: '', electronPath: '', appVersion: 'test', emit, onEnrollRequest,
      gate: { verify: async () => true, respond: () => true, close: () => undefined },
      createLocal: async ({ hooks: linkHooks }) => {
        event = linkHooks.onEvent
        return { request: async () => ({}), codexSend: () => undefined, close: () => undefined }
      },
    })
    cleanups.push(() => instance.shutdown())
    await instance.connect({ id: 'local', kind: 'local', name: '本机' }, {})
    event('node.enroll.request', { id: '1', request: { code: 'secret' } })
    event('node.status', {})
    expect(onEnrollRequest).toHaveBeenCalledWith({ id: '1', request: { code: 'secret' } })
    expect(emit.mock.calls.filter(([name]) => name === 'server.evt').map(([, payload]) => (payload as { name: string }).name))
      .toEqual(['node.status'])
  })

  it('节点身份随连接保存；改名保留，换指纹后丢弃', async () => {
    const userData = await temp()
    const stored: DirectTarget = { ...nodeTarget, node: { memberId: '1'.repeat(32), lan: ['192.168.1.2:47391'] } }
    await writeTargets(userData, [stored])
    const targets = await readTargets(userData)
    expect(targets[1]).toEqual(stored)
    const edit = { id: stored.id, kind: 'direct' as const, name: '改名', host: stored.host, port: stored.port, fingerprint: stored.fingerprint }
    expect(upsertDirectTarget(targets, edit, 'x').target.node).toEqual(stored.node)
    expect(upsertDirectTarget(targets, { ...edit, fingerprint: 'cd'.repeat(32) }, 'x').target.node).toBeUndefined()
    // 导入文件里带节点身份的连接不接收。
    const file = JSON.stringify({ format: 'qingcode-next-config', version: 1, connections: { targets: [stored], hostKeys: {} } })
    expect(parseConfigFile(file).config.connections?.targets).toEqual([])
  })
})
