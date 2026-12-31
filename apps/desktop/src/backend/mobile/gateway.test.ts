import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions } from 'node:https'
import { connect as connectTcp, createServer as createTcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PeerCertificate } from 'node:tls'
import { createGunzip, gzipSync, gunzipSync } from 'node:zlib'
import { remoteAgentReply } from '@qn/protocol'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppSettings, BackendParams } from '../../shared/backendApi'
import { defaultAppSettings } from '../settings/appSettings'
import { BackendRouter, RouterError, type WirePort } from '../router'
import type { SecretCipher } from '../secretStore'
import { loadOrCreateCertificate, type MobileCertificate } from './cert'
import { MobileGateway, type MobileGatewayOptions } from './gateway'
import type { GatewayEvent } from './gatewayEvents'
import { MAX_REQUEST_BYTES } from './gatewayHttp'
import { checkRpcWhitelist, forwardRpcParams, injectAgentPath, mobileAgentsFromSettings, mobileEventFromRouter, mobileTurnParams, parseBearerToken } from './gatewayPolicy'
import { DeviceStore, deviceFilePath, hashToken } from './pairing'
import { mobileProjectPreview } from './projectAccess'
import { MobileSettingsStore, mobileDirectory } from './settings'

type TestResponse = {
  status: number
  headers: IncomingHttpHeaders
  bytes: Buffer
  text: string
  json(): unknown
}

type EventStreamHandles = {
  ready: Promise<void>
  event: Promise<GatewayEvent>
  close(): void
}

const cipher: SecretCipher = {
  encrypt: async (text) => Buffer.from(text, 'utf8').toString('base64'),
  decrypt: async (encoded) => Buffer.from(encoded, 'base64').toString('utf8'),
}

const PAIR_CODE = 'Pair.Code!'
const disposeWorkbench = vi.fn()
const LOCAL_TARGET = { id: 'local' as const, kind: 'local' as const, name: '本机' }
const SANDBOX_IMAGE_REQUEST = { method: 'mobile.image.preview', params: {
  targetId: 'ssh-93', url: 'sandbox:/mnt/data/sub/preview%20image.png',
} }
const SANDBOX_IMAGE_SRC = 'data:image/png;base64,AA=='
const APP_SETTINGS: AppSettings = {
  general: {
    ...defaultAppSettings().general, globalAccessModes: { codex: 'auto', claude: 'auto' },
  },
  agents: {
    local: {
      codex: { enabled: true, path: '  C:\\tools\\codex.exe  ', configDir: 'C:\\Users\\me\\.codex' },
      claude: { enabled: true, path: 'C:\\Users\\me\\.local\\bin\\claude.exe', configDir: 'D:\\claude-cfg' },
      pi: { enabled: false, path: '' },
    },
    'ssh-93': { claude: { enabled: false } },
  },
  defaultAgents: { local: 'claude', 'ssh-93': 'pi' },
}

let userData = ''
let certificate: MobileCertificate | null = null
let gateway: MobileGateway | null = null
let router: BackendRouter
let deviceStore: DeviceStore
let port = 0
let now = 1000
let identityChecks = 0
let lastServerReq: unknown = null
let lastCodexSend: unknown = null
let agentSettingsAvailable = true
let projectTrusted = true
let handleCodexRequest: ((params: BackendParams<'codex.send'>) => void) | undefined
let handleProjectRead: ((params: Record<string, unknown>) => unknown) | undefined
let handleAgentReplay: ((params: Record<string, unknown>) => unknown) | undefined
let readPairingCode: (() => Promise<string>) | undefined
const accountEnroll = vi.fn<NonNullable<MobileGatewayOptions['accountEnroll']>>()

function httpsOptions(
  path: string,
  method: string,
  headers: Record<string, string | number>
): RequestOptions {
  return {
    host: '127.0.0.1',
    port,
    path,
    method,
    headers,
    ca: certificate?.cert ?? '',
    rejectUnauthorized: true,
    checkServerIdentity: (_hostname: string, peer: PeerCertificate) => {
      identityChecks += 1
      const actual = createHash('sha256').update(peer.raw).digest('hex')
      return actual === (certificate?.fingerprint ?? '')
        ? undefined
        : new Error('证书指纹不匹配')
    },
    agent: false,
  }
}

function requestJson(
  path: string,
  method: string,
  body?: unknown,
  token?: string,
  extraHeaders: Record<string, string> = {},
  httpPort?: number,
  forwardedHttpsPort?: number,
): Promise<TestResponse> {
  const payload = body === undefined ? null : JSON.stringify(body)
  const headers: Record<string, string | number> = { Accept: 'application/json', ...extraHeaders }
  if (payload !== null) {
    headers['Content-Type'] = 'application/json; charset=utf-8'
    headers['Content-Length'] = Buffer.byteLength(payload)
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return new Promise((resolve, reject) => {
    const request = httpPort ? httpRequest : httpsRequest
    const options = httpPort ? { host: '127.0.0.1', port: httpPort, method, path, headers, agent: false as const }
      : { ...httpsOptions(path, method, headers), port: forwardedHttpsPort ?? port }
    const req = request(options, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const bytes = Buffer.concat(chunks)
        const text = bytes.toString('utf8')
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bytes,
          text,
          json: () => (text ? JSON.parse(text) as unknown : null),
        })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function openEventStream(token: string, accept = (event: GatewayEvent) => event.name === 'target.state',
  webHeaders?: Record<string, string>, nativeHeaders: Record<string, string> = {}): EventStreamHandles {
  let resolveReady: () => void = () => undefined
  let rejectReady: (err: Error) => void = () => undefined
  let resolveEvent: (event: GatewayEvent) => void = () => undefined
  let rejectEvent: (err: Error) => void = () => undefined
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const event = new Promise<GatewayEvent>((resolve, reject) => {
    resolveEvent = resolve
    rejectEvent = reject
  })
  let readySettled = false
  let eventSettled = false
  let buffer = ''
  const options = httpsOptions(webHeaders ? '/web/events' : '/events', 'GET', {
    Accept: 'application/x-ndjson',
    ...(webHeaders ?? { Authorization: `Bearer ${token}`, ...nativeHeaders }),
  })
  const req = httpsRequest(options, (res) => {
    if (res.statusCode !== 200) {
      res.resume()
      const err = new Error(`事件流 HTTP ${res.statusCode}`)
      if (!readySettled) {
        readySettled = true
        rejectReady(err)
      }
      if (!eventSettled) {
        eventSettled = true
        rejectEvent(err)
      }
      return
    }
    const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(createGunzip()) : res
    body.on('error', () => undefined)
    body.setEncoding('utf8')
    body.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let parsed: GatewayEvent | null = null
        try {
          parsed = JSON.parse(line) as GatewayEvent
        } catch {
          // 忽略单个损坏行，继续解析后续 NDJSON。
        }
        if (parsed?.name === 'ping' && !readySettled) {
          readySettled = true
          resolveReady()
        } else if (parsed && accept(parsed) && !eventSettled) {
          eventSettled = true
          resolveEvent(parsed)
        }
        newline = buffer.indexOf('\n')
      }
    })
    res.on('end', () => {
      if (!eventSettled) {
        eventSettled = true
        rejectEvent(new Error('事件流提前结束'))
      }
    })
  })
  req.on('error', (err) => {
    if (!readySettled) {
      readySettled = true
      rejectReady(err)
    }
    if (!eventSettled) {
      eventSettled = true
      rejectEvent(err)
    }
  })
  req.end()
  return { ready, event, close: () => req.destroy() }
}

async function startGatewayFixture() {
  userData = await mkdtemp(join(tmpdir(), 'qn-mobile-gateway-'))
  const webRoot = join(userData, 'web')
  await mkdir(webRoot)
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>QingCode</title>')
  await writeFile(join(webRoot, 'icon-home.png'), 'home icon')
  const workbenchRoot = join(userData, 'workbench')
  await mkdir(join(workbenchRoot, 'assets'), { recursive: true })
  await writeFile(join(workbenchRoot, 'index.html'), '<!doctype html><title>工作台</title>')
  await writeFile(join(workbenchRoot, 'assets', 'index-a1.js'), 'export {}')
  await mkdir(join(webRoot, 'assets'))
  await writeFile(join(webRoot, 'assets', 'index-example.js'), 'export const example = true')
  await writeFile(join(webRoot, 'assets', 'index-example.js.gz'), gzipSync('export const example = true'))
  const directory = mobileDirectory(userData)
  certificate = await loadOrCreateCertificate(directory, { commonName: 'localhost' })
  const settings = new MobileSettingsStore(userData, cipher)
  await settings.setPassword(PAIR_CODE)
  deviceStore = new DeviceStore(deviceFilePath(directory), () => now)
  router = new BackendRouter()
  router.register('targets.list', () => [LOCAL_TARGET])
  router.register('projects.list', ({ targetId }) => targetId === 'local'
    ? [
        { id: 'test-project', targetId, path: '/project', name: '测试项目', lastOpenedAt: 0, trusted: projectTrusted },
        { id: 'hidden-project', targetId, path: '/hidden', name: '隐藏项目', lastOpenedAt: 0, trusted: true, hidden: true },
      ]
    : [])
  router.register('server.req', (params) => {
    lastServerReq = params
    const preview = params.params as { root?: string; path?: string } | undefined
    if (params.method === 'fs.project.preview' && preview?.root === '/mnt/data') {
      return { encoding: 'base64', content: 'AA==', truncated: preview.path === 'large.png' }
    }
    if (params.method === 'fs.temp.imagePreview') {
      if (preview?.path !== '/tmp/preview.png') throw new RouterError('permission', '仅支持预览目标机临时目录中的图片')
      return { encoding: 'base64', content: 'AA==', truncated: false }
    }
    if (params.method === 'fs.project.preview' && (params.params as { path?: string })?.path === 'legacy-installer.exe') {
      throw new RouterError('method', '未知方法: fs.project.preview')
    }
    if (params.method === 'fs.project.read' && handleProjectRead) return handleProjectRead(params.params as Record<string, unknown>)
    if (params.method === 'codex.replay' && handleAgentReplay) return handleAgentReplay(params.params as Record<string, unknown>)
    if (params.method === 'term.open') return params.params
    if (params.method === 'codex.open' && params.targetId === 'ssh-93') {
      return { capabilities: { accessModes: true, threadRecovery: true } }
    }
    if (params.method === 'codex.attach' && params.targetId === 'local') {
      return { lastSeq: 4, truncated: false, accessModes: (params.params as { agent?: string })?.agent !== 'pi' }
    }
    return { method: params.method }
  })
  router.register('codex.send', (params) => {
    lastCodexSend = params
    handleCodexRequest?.(params)
  })
  router.register('settings.get', () => {
    if (!agentSettingsAvailable) throw new Error('设置暂不可读')
    return APP_SETTINGS
  })
  gateway = new MobileGateway({
    router,
    devices: deviceStore,
    getPairingCode: () => readPairingCode?.() ?? settings.getPassword(),
    hubWebDirectory: directory,
    desktopName: '测试电脑',
    version: '0.0.1',
    now: () => now,
    heartbeatMs: 40,
    bindHost: '127.0.0.1',
    webRoot,
    webPushDirectory: directory,
    operationDirectory: join(directory, 'operations'),
    workbench: { root: workbenchRoot, createSession: () => ({ attach: () => undefined, dispose: disposeWorkbench }) },
    accountEnroll,
  })
  await gateway.start(0, certificate)
  port = gateway.boundPort ?? 0
}

async function stopGatewayFixture() {
  await gateway?.stop()
  if (userData) await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

describe('手机网关纯逻辑', () => {
  it('Windows 预览使用同一目标下最具体的项目，保留请求路径', async () => {
    const targetId = 'win'
    const path = 'd:\\WORK\\repo\\a.png'
    const invoke = vi.fn(async (method: string) => method === 'projects.list'
      ? [
          { targetId, path: 'D:\\work' },
          { targetId, path: '/D:/work/repo' },
          { targetId: 'other', path: path },
        ]
      : { path: 'actual', content: 'AAH/', encoding: 'base64' })
    await expect(mobileProjectPreview(invoke, { targetId, params: { path, encoding: 'base64' } }))
      .resolves.toEqual({ path, content: 'AAH/', encoding: 'base64' })
    expect(invoke).toHaveBeenLastCalledWith('server.req', {
      targetId, method: 'fs.project.preview',
      params: { root: 'D:/work/repo', path: 'a.png', encoding: 'base64' },
    })
  })

  it('Windows 临时 HTML 的首段和续读走目标机受限预览，旧服务提示重新连接', async () => {
    const targetId = 'win'
    const path = 'C:\\Users\\me\\AppData\\Local\\Temp\\compare.html'
    const invoke = vi.fn(async (method: string, _params: unknown) => method === 'projects.list'
      ? [] : { path: 'actual', encoding: 'utf8', content: '<h1>对比</h1>' })
    for (const offset of [undefined, 1024 * 1024]) {
      const length = 1024 * 1024
      await expect(mobileProjectPreview(invoke, { targetId, params: { path, offset, length, root: 'C:\\' } }))
        .resolves.toMatchObject({ path, content: '<h1>对比</h1>' })
      expect(invoke).toHaveBeenLastCalledWith('server.req', {
        targetId, method: 'fs.temp.htmlPreview', params: { path, offset, length },
      })
    }
    await expect(mobileProjectPreview(invoke, { targetId, params: { path, encoding: 'base64' } }))
      .rejects.toMatchObject({ code: 'forbidden' })
    invoke.mockResolvedValueOnce([]).mockRejectedValueOnce(new RouterError('method', '旧服务'))
    await expect(mobileProjectPreview(invoke, { targetId, params: { path } }))
      .rejects.toMatchObject({ code: 'preview_unsupported' })
    expect(checkRpcWhitelist('server.req', { targetId, method: 'fs.temp.htmlPreview' })).toMatchObject({ ok: false })
  })

  it('临时 CSS 只随 HTML 预览请求转发，手机不能直接调用目标机的受限接口', async () => {
    const targetId = 'win'
    const path = 'C:/Temp/styles/main.css'
    const htmlPath = 'C:/Temp/page.html'
    const invoke = vi.fn(async (method: string) => method === 'projects.list' ? [] : { content: 'p{}' })
    await expect(mobileProjectPreview(invoke, { targetId, params: { path, htmlPath, encoding: 'utf8', root: '/' } }))
      .resolves.toMatchObject({ path, content: 'p{}' })
    expect(invoke).toHaveBeenLastCalledWith('server.req', {
      targetId, method: 'fs.temp.stylePreview', params: { path, htmlPath },
    })
    for (const params of [{ path, encoding: 'utf8' }, { path, htmlPath, encoding: 'base64' },
      { path: 'C:/Temp/secret.txt', htmlPath, encoding: 'utf8' }]) {
      await expect(mobileProjectPreview(invoke, { targetId, params })).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(checkRpcWhitelist('server.req', { targetId, method: 'fs.temp.stylePreview' })).toMatchObject({ ok: false })
  })

  it('严格限制 RPC 白名单与 Bearer token', () => {
    expect(checkRpcWhitelist('targets.list', {}).ok).toBe(true)
    expect(checkRpcWhitelist('server.req', { method: 'codex.open' }).ok).toBe(true)
    expect(checkRpcWhitelist('targets.remove', {})).toMatchObject({
      ok: false,
      code: 'forbidden',
    })
    expect(checkRpcWhitelist('server.req', { method: 'server.shutdown' })).toMatchObject({
      ok: false,
      code: 'forbidden',
    })
    expect(checkRpcWhitelist('server.req', { method: 'server.update' })).toMatchObject({
      ok: false,
      code: 'forbidden',
    })
    expect(checkRpcWhitelist('server.req', {})).toMatchObject({
      ok: false,
      code: 'invalid_params',
    })
    const token = 'a'.repeat(64)
    expect(parseBearerToken(`Bearer ${token}`)).toBe(token)
    expect(parseBearerToken('Basic abc')).toBeNull()
  })

  it('server.req 允许文件预览与 PR 查询，拒绝工作区比较和写操作', () => {
    expect(checkRpcWhitelist('server.req', { targetId: 'local', method: 'fs.read' }).ok).toBe(true)
    expect(checkRpcWhitelist('server.req', { targetId: 'local', method: 'git.workspaceInfo' }).ok).toBe(true)
    expect(checkRpcWhitelist('server.req', { targetId: 'local', method: 'git.pr.status' }).ok).toBe(true)
    for (const method of [
      'git.worktree.landed',
      'git.status',
      'git.diff',
      'fs.write',
      'fs.delete',
      'fs.mkdir',
      'fs.createFile',
      'fs.rename',
      'fs.watch',
      'fs.search',
      'git.stage',
      'git.unstage',
      'git.discard',
      'git.commit',
      'git.switch',
      'git.push',
      'git.pull',
      'git.fetch',
      'git.show',
      'run.start',
      'run.stop',
      'schedule.list',
      'schedule.upsert',
      'schedule.runNow',
      'agent.probe',
      'agent.restart',
      'direct.reload',
      'codex.mcpReload',
      'plugins.codexInstalled',
    ]) {
      expect(checkRpcWhitelist('server.req', { targetId: 'local', method })).toMatchObject({
        ok: false,
        code: 'forbidden',
      })
    }
    expect(checkRpcWhitelist('mobile.agents', {}).ok).toBe(true)
    expect(checkRpcWhitelist('settings.get', {})).toMatchObject({ ok: false, code: 'forbidden' })
    expect(checkRpcWhitelist('settings.save', {})).toMatchObject({ ok: false, code: 'forbidden' })
  })

  it('codex.send 里只放行手机用到的 qingcode 方法，并要求会话与任务 ID', () => {
    const send = (method: string, params?: unknown, agent = method === 'mcpServerStatus/list' ? 'codex' : 'claude') =>
      checkRpcWhitelist('codex.send', { targetId: 'local', agent,
        msg: { id: 'c1', method, params } })
    const retry = { threadId: 't', turnId: 'turn', mode: 'retry' }
    expect(send('qingcode/thread/recover', retry, 'codex').ok).toBe(true)
    expect(send('qingcode/thread/recover', { ...retry, turnId: '' }, 'codex').ok).toBe(false)
    expect(send('qingcode/thread/recover', { threadId: 't', mode: 'switch', model: 'new' }, 'codex').ok).toBe(true)
    expect(send('qingcode/thread/recover', retry, 'claude').ok).toBe(false)
    expect(send('qingcode/thread/recover', retry, 'pi').ok).toBe(false)
    expect(send('qingcode/backgroundTasks/list', { threadId: 't' }).ok).toBe(true)
    expect(send('qingcode/backgroundTasks/stop', { threadId: 't', taskId: 'build' }).ok).toBe(true)
    expect(send('qingcode/backgroundTasks/list', { threadId: 't' }, 'codex').ok).toBe(true)
    expect(send('qingcode/backgroundTasks/stop', { threadId: 't', taskId: '42' }, 'codex').ok).toBe(true)
    expect(send('qingcode/backgroundTasks/list', { threadId: 't' }, 'pi').ok).toBe(false)
    expect(send('thread/backgroundTerminals/terminate', { threadId: 't', processId: '42' }, 'codex').ok).toBe(false)
    expect(send('qingcode/commands/list', { threadId: 't' }).ok).toBe(true)
    expect(send('qingcode/mcp/status', { threadId: 't' }).ok).toBe(true)
    expect(send('mcpServerStatus/list', { threadId: 't', detail: 'toolsAndAuthOnly' }).ok).toBe(true)
    for (const [method, params] of [
      ['qingcode/backgroundTasks/list', undefined],
      ['qingcode/commands/list', { threadId: '' }],
      ['qingcode/mcp/status', {}],
      ['mcpServerStatus/list', { detail: 'toolsAndAuthOnly' }],
      ['mcpServerStatus/list', { threadId: 't', detail: 'full' }],
      ['qingcode/backgroundTasks/stop', { threadId: 't' }],
      ['qingcode/backgroundTasks/stop', { threadId: 't', taskId: 7 }],
    ] as const) {
      expect(send(method, params)).toMatchObject({ ok: false, code: 'invalid_params' })
    }
    // 文件回滚只在电脑上提供，试运行也不放行；新增的扩展方法默认拒绝。
    for (const method of ['qingcode/files/rewind', 'qingcode/anything']) {
      expect(send(method, { threadId: 't', turnId: 'u', dryRun: true })).toMatchObject({ ok: false, code: 'forbidden' })
    }
    for (const method of ['config/mcpServer/reload', 'plugin/installed']) {
      expect(checkRpcWhitelist('codex.send', { targetId: 'local', agent: 'codex', msg: { id: 'c2', method } }))
        .toMatchObject({ ok: false, code: 'forbidden' })
    }
    expect(send('thread/read', { threadId: 't' }).ok).toBe(true)
    const read = { targetId: 'local', agent: 'claude', msg: { id: 'path', method: 'thread/read',
      params: { threadId: 't', includeTurns: false, qingcodeStoragePathOnly: true, directory: '/outside' } } }
    expect(checkRpcWhitelist('codex.send', read).ok).toBe(true)
    expect(forwardRpcParams({ method: 'codex.send', params: read }, 'codex.send')).toEqual({
      ...read, msg: { ...read.msg, params: { threadId: 't', includeTurns: false, qingcodeStoragePathOnly: true } },
    })
  })

  it('按 Agent 限制账户请求，并且只转发手机使用的账户字段', () => {
    const body = (method: string, params: unknown = {}) => ({
      method: 'codex.send', params: { targetId: 'local', msg: { id: 'c1', method, params } },
    })
    for (const method of ['getAuthStatus', 'account/login/start', 'account/logout', 'account/sendAddCreditsNudgeEmail', 'config/read']) {
      const call = body(method)
      expect(checkRpcWhitelist(call.method, call.params)).toMatchObject({ ok: false, code: 'forbidden' })
    }
    expect(forwardRpcParams(body('account/read', { refreshToken: false }), 'codex.send'))
      .toMatchObject({ msg: { params: { refreshToken: false } } })
    const read = body('account/read', { refreshToken: true })
    expect(checkRpcWhitelist(read.method, read.params, 'pi')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(forwardRpcParams(read, 'codex.send')).toMatchObject({ msg: { params: {} } })
    const redeem = body('account/rateLimitResetCredit/consume')
    expect(checkRpcWhitelist(redeem.method, redeem.params)).toMatchObject({ ok: false, code: 'invalid_params' })
    expect(checkRpcWhitelist(redeem.method, body('account/rateLimitResetCredit/consume', { idempotencyKey: 'test-id' }).params).ok).toBe(true)
    expect(remoteAgentReply('account/read', { id: 'c1', result: {
      account: { type: 'chatgpt', planType: 'pro', authToken: 'synthetic-marker' }, accessToken: 'synthetic-marker',
    } })).toEqual({ id: 'c1', result: { account: { type: 'chatgpt', planType: 'pro' } } })
  })

  it('只向支持压缩重点的 Agent 转发手机填写的重点', () => {
    const body = { params: { targetId: 'local', agent: 'pi', msg: { id: 'compact', method: 'thread/compact/start',
      params: { threadId: 't', instructions: '保留测试结论', unknown: 'discard' } } } }
    expect(checkRpcWhitelist('codex.send', body.params).ok).toBe(true)
    expect(forwardRpcParams(body, 'codex.send')).toMatchObject({ msg: { params: { threadId: 't', instructions: '保留测试结论' } } })
    expect(forwardRpcParams(body, 'codex.send')).not.toMatchObject({ msg: { params: { unknown: 'discard' } } })
    expect(checkRpcWhitelist('codex.send', { ...body.params, agent: 'claude' }).ok).toBe(true)
    expect(checkRpcWhitelist('codex.send', { ...body.params, agent: 'codex' })).toMatchObject({ ok: false, code: 'invalid_params' })
  })

  it('mobile.agents 只返回启用状态与默认 Agent，不含路径与配置目录', () => {
    const result = mobileAgentsFromSettings(APP_SETTINGS)
    expect(result).toEqual({
      defaultAgent: 'codex',
      defaultAgents: { local: 'claude', 'ssh-93': 'pi' },
      globalAccessModes: { codex: 'auto', claude: 'auto' },
      globalAccessMode: 'auto',
      claudeDefaultView: 'sdk',
      agents: {
        local: { codex: { enabled: true, runtimeId: expect.stringMatching(/^[a-f0-9]{64}$/) },
          claude: { enabled: true, terminalView: 'sdk', runtimeId: expect.stringMatching(/^[a-f0-9]{64}$/) }, pi: { enabled: false } },
        'ssh-93': { claude: { enabled: false, terminalView: 'sdk', runtimeId: expect.stringMatching(/^[a-f0-9]{64}$/) } },
      },
    })
    const text = JSON.stringify(result)
    expect(text).not.toContain('path')
    expect(text).not.toContain('configDir')
    expect(text).not.toContain('codex.exe')
    expect(mobileAgentsFromSettings(null)).toEqual({ defaultAgent: 'codex', claudeDefaultView: 'sdk', agents: {} })
    expect(mobileAgentsFromSettings({ general: { defaultAgent: 'gpt' }, agents: [] })).toEqual({
      defaultAgent: 'codex',
      claudeDefaultView: 'sdk',
      agents: {},
    })
    const polluted = JSON.parse('{"agents":{"__proto__":{"codex":{"enabled":false}}}}') as unknown
    expect(Object.keys(mobileAgentsFromSettings(polluted).agents)).toEqual(['__proto__'])
    expect(({} as Record<string, unknown>).codex).toBeUndefined()
  })

  it('preserves the single-message translation opt-out when applying mobile access overrides', () => {
    const params = { threadId: 'thread', input: [], qingcodeSkipTranslation: true, qingcodeInsert: true }
    const turn = { targetId: 'local', agent: 'codex', accessMode: 'auto', msg: { id: 'turn', method: 'turn/start', params } }
    expect(mobileTurnParams(turn)).toHaveProperty('msg.params.qingcodeSkipTranslation', true)
    expect(mobileTurnParams(turn)).toHaveProperty('msg.params.qingcodeInsert', true)
  })

  it('按本轮 Agent 核对继承档位，两者不同时省略旧版的统一档位', () => {
    const globalAccessModes = { codex: 'auto', claude: 'default' }
    const settings = { general: { globalAccessModes } }
    expect(mobileAgentsFromSettings(settings)).toHaveProperty('globalAccessModes', globalAccessModes)
    expect(mobileAgentsFromSettings(settings)).not.toHaveProperty('globalAccessMode')
    const turn = {
      targetId: 'local', inheritAccess: true,
      msg: { id: 'turn', method: 'turn/start', params: { threadId: 'thread', input: [] } },
    }
    expect(mobileTurnParams({ ...turn, agent: 'codex', accessMode: 'auto' }, settings))
      .toHaveProperty('msg.params.approvalsReviewer', 'auto_review')
    expect(mobileTurnParams({ ...turn, agent: 'claude', accessMode: 'default' }, settings))
      .not.toHaveProperty('msg.params.claudePermissionMode')
    expect(() => mobileTurnParams({ ...turn, agent: 'claude', accessMode: 'auto' }, settings))
      .toThrow(expect.objectContaining({ code: 'access_mode_changed' }))
  })

  it('mobile.agents 下发隐藏模型名单，坏数据丢弃', () => {
    const result = mobileAgentsFromSettings({ general: { hiddenModels: { claude: ['default', 1], gpt: ['x'] } }, agents: {} })
    expect(result.hiddenModels).toEqual({ claude: ['default'] })
    expect('hiddenModels' in mobileAgentsFromSettings({ general: { hiddenModels: { claude: [] } } })).toBe(false)
  })

  it('codex.open 以电脑设置指定可执行文件和配置目录', () => {
    expect(injectAgentPath({ targetId: 'local', method: 'codex.open', params: { agent: 'codex' } }, APP_SETTINGS))
      .toEqual({ targetId: 'local', method: 'codex.open', params: {
        agent: 'codex', codexPath: 'C:\\tools\\codex.exe', codexHome: 'C:\\Users\\me\\.codex', codexBackgroundTasks: true,
      } })
    expect(injectAgentPath({ targetId: 'local', method: 'codex.open', params: { agent: 'claude' } }, APP_SETTINGS))
      .toEqual({
        targetId: 'local',
        method: 'codex.open',
        params: { agent: 'claude', claudeSdk: true, claudePath: 'C:\\Users\\me\\.local\\bin\\claude.exe', claudeConfigDir: 'D:\\claude-cfg' },
      })
    // 缺省 agent 视为 codex；手机自带的路径被丢弃并以设置为准。
    expect(injectAgentPath(
      { targetId: 'local', method: 'codex.open', params: {
        codexPath: '/tmp/evil', claudePath: '/tmp/x', codexHome: '/tmp/arbitrary', claudeConfigDir: '/tmp/other',
      } },
      APP_SETTINGS,
    )).toEqual({ targetId: 'local', method: 'codex.open', params: {
      codexPath: 'C:\\tools\\codex.exe', codexHome: 'C:\\Users\\me\\.codex', codexBackgroundTasks: true,
    } })
    // 设置里路径为空或没有该目标：不补路径，由 server 自动解析；手机路径同样丢弃。
    expect(injectAgentPath(
      { targetId: 'local', method: 'codex.open', params: { agent: 'pi', piPath: '/tmp/pi' } },
      APP_SETTINGS,
    )).toEqual({ targetId: 'local', method: 'codex.open', params: { agent: 'pi' } })
    expect(injectAgentPath({ targetId: 'ssh-93', method: 'codex.open', params: { agent: 'claude' } }, APP_SETTINGS))
      .toEqual({ targetId: 'ssh-93', method: 'codex.open', params: { agent: 'claude', claudeSdk: true } })
    expect(injectAgentPath({ targetId: 'local', method: 'codex.open' }, null))
      .toEqual({ targetId: 'local', method: 'codex.open', params: { codexBackgroundTasks: true } })
    // 后台任务默认开启，电脑上关闭后手机也不能自行开启。
    const taskOpen = { targetId: 'local', method: 'codex.open', params: { codexBackgroundTasks: true } }
    expect(injectAgentPath(taskOpen, { agents: { local: { codex: { backgroundTasks: false } } } }))
      .not.toHaveProperty('params.codexBackgroundTasks')
    // 其他方法原样透传。
    const attach = { targetId: 'local', method: 'codex.attach', params: { agent: 'claude', sinceSeq: 3 } }
    expect(injectAgentPath(attach, APP_SETTINGS)).toBe(attach)
  })

  it('允许手机手动重查认证，运行路径以电脑设置为准', () => {
    const request = { targetId: 'local', method: 'agent.authStatus', params: {
      agent: 'claude', claudePath: '/tmp/other-program', claudeConfigDir: '/tmp/other-profile', refreshToken: true, force: true, details: true,
    } }
    expect(checkRpcWhitelist('server.req', request).ok).toBe(true)
    expect(injectAgentPath(request, APP_SETTINGS)).toEqual({ targetId: 'local', method: 'agent.authStatus', params: {
      agent: 'claude', force: true, details: true, claudePath: 'C:\\Users\\me\\.local\\bin\\claude.exe', claudeConfigDir: 'D:\\claude-cfg',
    } })
  })

  it('只转发手机可见事件，主机指纹确认不泄漏 promptId', () => {
    expect(mobileEventFromRouter('codex.recv', { targetId: 'local', agent: 'claude' }))
      .toEqual({ name: 'codex.recv', payload: { targetId: 'local', agent: 'claude' } })
    expect(mobileEventFromRouter('codex.recv', { targetId: 'local', seq: null, msg: { id: 'c1', result: {} } }))
      .toBeNull()
    expect(mobileEventFromRouter('hostKey.prompt', {
      promptId: 'p1',
      host: '192.168.10.93',
      port: 22,
      fingerprint: 'SHA256:secret',
    })).toEqual({
      name: 'mobile.notice',
      payload: {
        kind: 'hostKey',
        message: '请在电脑上确认主机指纹',
        host: '192.168.10.93',
        port: 22,
      },
    })
    expect(mobileEventFromRouter('secret.internal', {})).toBeNull()
    expect(mobileEventFromRouter('settings.defaultAgents', {})).toEqual({ name: 'settings.defaultAgents', payload: {} })
    expect(mobileEventFromRouter('target.removed', { id: 'ssh-old' })).toEqual({ name: 'target.removed', payload: { id: 'ssh-old' } })
  })

  it('拦截桌面终端和定时任务事件并保留其他服务端事件', () => {
    for (const name of ['term.data', 'term.exit', 'term.resized', 'term.error', 'term.activity', 'schedule.changed', 'ui.open']) {
      expect(mobileEventFromRouter('server.evt', { targetId: 'local', name, payload: {} })).toBeNull()
    }
    const payload = { targetId: 'local', name: 'fs.changed', payload: { path: '/project/file' } }
    expect(mobileEventFromRouter('server.evt', payload)).toEqual({ name: 'server.evt', payload })
    const reminder = { targetId: 'local', name: 'ui.notify', payload: { body: 'hello' } }
    expect(mobileEventFromRouter('server.evt', reminder)).toEqual({ name: 'server.evt', payload: reminder })
    expect(mobileEventFromRouter('server.evt', { ...reminder, replay: true })).toBeNull()
  })
})

describe('手机网关 HTTPS 集成', () => {
  beforeAll(startGatewayFixture)
  afterAll(stopGatewayFixture)

  it('连续请求复用同一条 TLS 连接，并声明空闲保留时间', async () => {
    const agent = new HttpsAgent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false })
    const probe = () => new Promise<{ localPort?: number; keepAlive?: string | string[] }>((resolve, reject) => {
      const req = httpsRequest({ host: '127.0.0.1', port, path: '/probe', agent }, (res) => {
        const localPort = res.socket.localPort
        res.resume().once('end', () => resolve({ localPort, keepAlive: res.headers['keep-alive'] }))
      })
      req.once('error', reject).end()
    })
    try {
      const first = await probe()
      await new Promise((resolve) => setImmediate(resolve))
      expect(first.keepAlive).toBe('timeout=110')
      expect((await probe()).localPort).toBe(first.localPort)
    } finally {
      agent.destroy()
    }
  })

  it('探针 → 失败锁定 → 配对 → RPC → 事件 → 撤销全流程', async () => {
    expect(port).toBeGreaterThan(0)
    expect(identityChecks).toBe(0)

    const probe = await requestJson('/probe', 'GET')
    expect(probe.status).toBe(200)
    expect(probe.json()).toMatchObject({
      name: '测试电脑',
      desktopName: '测试电脑',
      version: '0.0.1',
      protocol: 1,
      fingerprint: certificate?.fingerprint,
    })
    expect(identityChecks).toBeGreaterThan(0)

    for (let index = 0; index < 10; index += 1) {
      const failed = await requestJson('/pair', 'POST', {
        code: `wrong-${index}`,
        deviceName: '手机',
      })
      expect(failed.status).toBe(index === 9 ? 429 : 401)
    }
    const locked = await requestJson('/pair', 'POST', {
      code: PAIR_CODE,
      deviceName: '手机',
    })
    expect(locked.status).toBe(429)
    expect(locked.headers['retry-after']).toBe('600')

    now += 600_000
    const paired = await requestJson('/pair', 'POST', {
      code: PAIR_CODE,
      deviceName: '我的手机',
    })
    expect(paired.status).toBe(200)
    const pairResult = paired.json() as { token: string; desktopName: string }
    expect(pairResult.token).toMatch(/^[0-9a-f]{64}$/)
    expect(pairResult.desktopName).toBe('测试电脑')
    const token = pairResult.token

    const remote = { id: 'direct', kind: 'direct' as const, name: '远端', host: 'host.invalid', port: 47390, fingerprint: 'a'.repeat(64) }
    router.register('targets.list', () => [LOCAL_TARGET, { ...remote, note: '电脑端备注' }])
    try {
      const targets = await requestJson('/rpc', 'POST', { method: 'targets.list', params: {} }, token)
      expect(targets.status).toBe(200)
      expect(targets.json()).toEqual([LOCAL_TARGET, remote])
      const machine = { local: false, online: true, addedAt: 1, links: [] }
      router.register('account.status', () => ({
        state: 'ready' as const, clients: [], candidates: [], pendingSync: 0,
        machines: [
          { ...machine, memberId: 'a', local: true, targetId: 'local', name: '工作站' },
          { ...machine, memberId: 'b', targetId: remote.id, name: '构建机' },
          { ...machine, memberId: 'c', name: '其他节点' },
        ],
      }))
      const renamed = await requestJson('/rpc', 'POST', { method: 'targets.list', params: {} }, token)
      expect(renamed.json()).toEqual([{ ...LOCAL_TARGET, name: '工作站' }, { ...remote, name: '构建机' }])
    } finally {
      router.register('targets.list', () => [LOCAL_TARGET])
      router.register('account.status', () => ({ state: 'none' as const, clients: [], machines: [], candidates: [], pendingSync: 0 }))
    }

    // 机型随已授权请求更新，缺失或编码损坏时保留上次的名称。
    for (const [header, name] of [['%E6%B5%8B%E8%AF%95%2014', '测试 14'], ['%E5%B0', '测试 14'], [undefined, '测试 14']] as const) {
      const named = await requestJson('/rpc', 'POST', { method: 'targets.list', params: {} }, token,
        header ? { 'X-QingCode-Device-Name': header } : {})
      expect(named.status).toBe(200)
      expect((await deviceStore.list()).map((device) => device.name)).toEqual([name])
    }

    // 电脑端隐藏的项目不下发给手机。
    const projects = await requestJson('/rpc', 'POST', { method: 'projects.list', params: { targetId: 'local' } }, token)
    expect(projects.status).toBe(200)
    expect((projects.json() as { id: string }[]).map(({ id }) => id)).toEqual(['test-project'])

    const gitInfo = (cwd: string) => requestJson('/rpc', 'POST', {
      method: 'server.req', params: { targetId: 'local', method: 'git.workspaceInfo', params: { cwd, id: 'ignored' } },
    }, token)
    expect((await gitInfo('/project')).status).toBe(200)
    expect(lastServerReq).toEqual({ targetId: 'local', method: 'git.workspaceInfo', params: { cwd: '/project' } })
    expect((await gitInfo('/hidden')).status).toBe(403)
    expect((await gitInfo('/unknown')).status).toBe(403)

    const forbiddenMethod = await requestJson(
      '/rpc',
      'POST',
      { method: 'targets.remove', params: { id: 'x' } },
      token
    )
    expect(forbiddenMethod.status).toBe(403)
    expect(forbiddenMethod.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    const forbiddenInner = await requestJson(
      '/rpc',
      'POST',
      { method: 'server.req', params: { targetId: 'local', method: 'server.shutdown' } },
      token
    )
    expect(forbiddenInner.status).toBe(403)

    const allowedInner = await requestJson(
      '/rpc',
      'POST',
      { method: 'server.req', params: { targetId: 'local', method: 'ping' } },
      token
    )
    expect(allowedInner.status).toBe(200)
    expect(lastServerReq).toMatchObject({ targetId: 'local', method: 'ping' })

    const activity = { targetId: 'local', method: 'codex.status', params: { chatActivity: 'all' } }
    await requestJson('/rpc', 'POST', { method: 'server.req', params: activity }, token)
    expect(lastServerReq).toMatchObject({ params: { chatActivity: 'structured' } })
    gateway?.setTerminalEnabled(true)
    try {
      await requestJson('/rpc', 'POST', { method: 'server.req', params: activity }, token)
      expect(lastServerReq).toMatchObject(activity)
    } finally {
      gateway?.setTerminalEnabled(false)
    }

    const agentRpc = await requestJson(
      '/rpc',
      'POST',
      {
        method: 'codex.send',
        params: { targetId: 'local', msg: { id: 'agent-list', method: 'thread/list' } },
        agent: 'claude',
      },
      token
    )
    expect(agentRpc.status).toBe(200)
    expect(lastCodexSend).toMatchObject({ targetId: 'local', agent: 'claude' })

    const turn = await requestJson('/rpc', 'POST', {
      method: 'codex.send',
      params: { targetId: 'local', msg: { id: 'c1', method: 'turn/start', params: {
        threadId: 'thread', input: [], claudePermissionMode: 'bypassPermissions',
        qingcodeAccessOverride: true, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
      } } },
    }, token)
    expect(turn.status).toBe(200)
    expect(lastCodexSend).toEqual({ targetId: 'local', msg: {
      id: expect.any(String), method: 'turn/start', params: {
        threadId: 'thread', input: [], approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, qingcodeAccessOverride: true,
      },
    } })
    const forwarded = lastCodexSend
    agentSettingsAvailable = false
    try {
      const rejected = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
        targetId: 'local', agent: 'claude', msg: { id: 'settings-down', method: 'turn/start', params: { threadId: 'thread', input: [] } },
      } }, token)
      expect(rejected.json()).toMatchObject({ error: { code: 'access_settings_unavailable' } })
      expect(lastCodexSend).toBe(forwarded)
    } finally {
      agentSettingsAvailable = true
    }

    for (const [targetId, agent, supported] of [
      ['local', 'codex', true], ['local', 'claude', true], ['local', 'pi', false], ['ssh-93', 'codex', false],
    ] as const) {
      const attached = await requestJson('/rpc', 'POST', { method: 'server.req', params: {
        targetId, method: 'codex.attach', params: { agent, sinceSeq: 4 },
      } }, token)
      expect(attached.status).toBe(200)
      if (supported) expect(attached.json()).toHaveProperty('mobileAccessModes', true)
      else expect(attached.json()).not.toHaveProperty('mobileAccessModes')
    }
    const openedWithAccessModes = await requestJson('/rpc', 'POST', { method: 'server.req', params: {
      targetId: 'ssh-93', method: 'codex.open', params: { agent: 'codex' },
    } }, token)
    expect(openedWithAccessModes.json()).toHaveProperty('mobileAccessModes', true)
    expect(openedWithAccessModes.json()).toHaveProperty('mobileThreadRecovery', true)

    const turnRequest = (agent: string, accessMode: string) => ({
      method: 'mobile.turn.start',
      params: { targetId: 'local', agent, accessMode, msg: { id: 'c2', method: 'turn/start', params: {
        threadId: 'thread', input: [], model: 'test-model', clientUserMessageId: 'mobile-user', claudePermissionMode: 'bypassPermissions',
        approvalPolicy: 'on-request', sandboxPolicy: { type: 'dangerFullAccess' },
      } } },
    })
    const codexAuto = await requestJson('/rpc', 'POST', turnRequest('codex', 'auto'), token)
    expect(codexAuto.status).toBe(200)
    expect(lastCodexSend).toEqual({ targetId: 'local', agent: 'codex', msg: {
      id: expect.any(String), method: 'turn/start', params: {
        threadId: 'thread', input: [], model: 'test-model', clientUserMessageId: 'mobile-user',
        approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, qingcodeAccessOverride: true,
      },
    } })
    const claudeTurn = await requestJson('/rpc', 'POST', turnRequest('claude', 'fullAccess'), token)
    expect(claudeTurn.status).toBe(200)
    expect(lastCodexSend).toEqual({ targetId: 'local', agent: 'claude', msg: {
      id: expect.any(String), method: 'turn/start',
      params: { threadId: 'thread', input: [], model: 'test-model', clientUserMessageId: 'mobile-user', claudePermissionMode: 'bypassPermissions' },
    } })
    const claudeAuto = await requestJson('/rpc', 'POST', turnRequest('claude', 'auto'), token)
    expect(claudeAuto.status).toBe(200)
    expect(lastCodexSend).toEqual({ targetId: 'local', agent: 'claude', msg: {
      id: expect.any(String), method: 'turn/start',
      params: { threadId: 'thread', input: [], model: 'test-model', clientUserMessageId: 'mobile-user', claudePermissionMode: 'auto' },
    } })
    // 计划模式只对声明了该能力的 Agent 生效（不支持的在下面的拒绝清单里）。
    expect((await requestJson('/rpc', 'POST', turnRequest('claude', 'plan'), token)).status).toBe(200)
    expect(lastCodexSend).toMatchObject({ msg: { params: { claudePermissionMode: 'plan' } } })
    const rewind = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
      targetId: 'local', agent: 'claude', msg: { id: 'rw', method: 'qingcode/files/rewind', params: { threadId: 'thread', turnId: 't', dryRun: false } },
    } }, token)
    expect(rewind.status).toBe(403)
    const forwardedTurn = lastCodexSend
    const inheritedTurn = (agent: string, mode: string) => {
      const request = turnRequest(agent, mode)
      return { ...request, params: { ...request.params, inheritAccess: true } }
    }
    const staleAccess = await requestJson('/rpc', 'POST', inheritedTurn('codex', 'default'), token)
    expect(staleAccess.status).toBe(409)
    expect(lastCodexSend).toBe(forwardedTurn)
    for (const [agent, mode] of [['pi', 'fullAccess'], ['codex', 'plan'], ['codex', 'readOnly'], ['codex', 'invalid']] as const) {
      const rejected = await requestJson('/rpc', 'POST', turnRequest(agent, mode), token)
      expect(rejected.status).toBe(400)
      expect(lastCodexSend).toBe(forwardedTurn)
    }
    expect((await requestJson('/rpc', 'POST', inheritedTurn('codex', 'auto'), token)).status).toBe(200)
    expect(lastCodexSend).toMatchObject({ msg: { params: { approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite' } } } })
    expect((await requestJson('/rpc', 'POST', inheritedTurn('claude', 'auto'), token)).status).toBe(200)
    expect(lastCodexSend).toMatchObject({ msg: { params: { claudePermissionMode: 'auto' } } })
    const defaultTurn = turnRequest('codex', 'default')
    expect((await requestJson('/rpc', 'POST', {
      ...defaultTurn, params: { ...defaultTurn.params, inheritAccess: false },
    }, token)).status).toBe(200)
    expect(lastCodexSend).toEqual({ targetId: 'local', agent: 'codex', msg: {
      id: expect.any(String), method: 'turn/start', params: {
        threadId: 'thread', input: [], model: 'test-model', clientUserMessageId: 'mobile-user',
      },
    } })

    const agents = await requestJson('/rpc', 'POST', { method: 'mobile.agents', params: {} }, token)
    expect(agents.status).toBe(200)
    expect(agents.json()).toEqual({ ...mobileAgentsFromSettings(APP_SETTINGS), fastHistoryOpen: true, fastHistoryRead: true, historyPreload: true, backgroundQueue: true,
      queueSession: expect.stringMatching(/^[0-9a-f-]{36}$/), agentAuthRuntimeIds: true, operationReceipts: true, queueStatus: true,
      projectTrustOnAdd: true, projectTrustOnEdit: true,
      webPreview: true, agentTerminals: true, terminalChatDiscovery: true, terminalForkFromReply: true, conversationDefaults: { codex: 'chat', claude: 'terminal', pi: 'chat' }, terminalEnabled: false })
    expect(agents.text).not.toContain('claude.exe')

    const claudeOpened = await requestJson(
      '/rpc',
      'POST',
      {
        method: 'server.req',
        params: { targetId: 'local', method: 'codex.open', params: {
          agent: 'claude', claudePath: '/tmp/evil', claudeConfigDir: '/tmp/arbitrary',
        } },
      },
      token
    )
    expect(claudeOpened.status).toBe(200)
    expect(lastServerReq).toEqual({
      targetId: 'local',
      method: 'codex.open',
      params: { agent: 'claude', claudeSdk: true, claudePath: 'C:\\Users\\me\\.local\\bin\\claude.exe', claudeConfigDir: 'D:\\claude-cfg' },
    })

    const fileRead = await requestJson(
      '/rpc',
      'POST',
      { method: 'server.req', params: { targetId: 'local', method: 'fs.read',
        params: { path: '/project/src/a.txt', offset: 5, length: 20, root: '/outside' } } },
      token
    )
    expect(fileRead.status).toBe(200)
    expect(fileRead.json()).toMatchObject({ path: '/project/src/a.txt' })
    const scopedRead = lastServerReq
    expect(scopedRead).toMatchObject({
      targetId: 'local', method: 'fs.project.preview',
      params: { root: '/project', path: 'src/a.txt', offset: 5, length: 20 },
    })
    for (const path of ['/project-neighbor/a.txt', '/project/../outside/a.txt']) {
      const blocked = await requestJson('/rpc', 'POST', {
        method: 'server.req', params: { targetId: 'local', method: 'fs.read', params: { path } },
      }, token)
      expect(blocked.status).toBe(403)
      expect(lastServerReq).toBe(scopedRead)
    }
    const writeFile = await requestJson(
      '/rpc',
      'POST',
      { method: 'server.req', params: { targetId: 'local', method: 'fs.write', params: { path: 'C:\\a.txt', content: 'x' } } },
      token
    )
    expect(writeFile.status).toBe(403)
    expect(lastServerReq).toBe(scopedRead)

    const tempImageRead = await requestJson('/rpc', 'POST', {
      method: 'server.req', params: { targetId: 'ssh-93', method: 'fs.read', params: { path: '/tmp/preview.png', encoding: 'base64' } },
    }, token)
    expect(tempImageRead.status).toBe(200)
    expect(tempImageRead.json()).toMatchObject({ path: '/tmp/preview.png', content: 'AA==', encoding: 'base64' })
    expect(lastServerReq).toEqual({ targetId: 'ssh-93', method: 'fs.temp.imagePreview', params: { path: '/tmp/preview.png' } })
    const scopedTempRead = lastServerReq
    for (const params of [
      { path: '/tmp/preview.png', encoding: 'base64', offset: 16 },
      { path: '/tmp/preview.png', encoding: 'utf8' },
      { path: '/tmp/preview.svg', encoding: 'base64' },
    ]) {
      expect((await requestJson('/rpc', 'POST', { method: 'server.req', params: { targetId: 'ssh-93', method: 'fs.read', params } }, token)).status)
        .toBe(403)
      expect(lastServerReq).toBe(scopedTempRead)
    }
    expect((await requestJson('/rpc', 'POST', {
      method: 'server.req', params: { targetId: 'ssh-93', method: 'fs.temp.imagePreview', params: { path: '/tmp/preview.png' } },
    }, token)).status).toBe(403)
    expect(lastServerReq).toBe(scopedTempRead)
    expect((await requestJson('/rpc', 'POST', {
      method: 'server.req', params: { targetId: 'ssh-93', method: 'fs.read', params: { path: '/outside/preview.png', encoding: 'base64' } },
    }, token)).status).toBe(403)

    expect((await requestJson('/rpc', 'POST', SANDBOX_IMAGE_REQUEST)).status).toBe(401)
    const sandboxImage = await requestJson('/rpc', 'POST', { ...SANDBOX_IMAGE_REQUEST, params: {
      ...SANDBOX_IMAGE_REQUEST.params, root: '/outside', encoding: 'utf8', offset: 16, length: 10,
    } }, token)
    expect(sandboxImage.json()).toBe(SANDBOX_IMAGE_SRC)
    expect(lastServerReq).toEqual({ targetId: 'ssh-93', method: 'fs.project.preview', params: {
      root: '/mnt/data', path: 'sub/preview image.png', encoding: 'base64', length: 5 * 1024 * 1024,
    } })
    const scopedImage = lastServerReq
    for (const url of ['sandbox:/mnt/data/%2e%2e/image.png', 'sandbox:/mnt/data/sub%2fimage.png',
      'sandbox:/mnt/data/image.svg', 'sandbox:/mnt/other/image.png', '/mnt/data/image.png']) {
      const blocked = await requestJson('/rpc', 'POST', { ...SANDBOX_IMAGE_REQUEST, params: {
        ...SANDBOX_IMAGE_REQUEST.params, url,
      } }, token)
      expect(blocked.status).toBe(403)
      expect(lastServerReq).toBe(scopedImage)
    }
    const largeImage = await requestJson('/rpc', 'POST', { ...SANDBOX_IMAGE_REQUEST, params: {
      ...SANDBOX_IMAGE_REQUEST.params, url: 'sandbox:/mnt/data/large.png',
    } }, token)
    expect(largeImage.json()).toMatchObject({ error: { code: 'too_large' } })

    const tooLarge = await requestJson('/pair', 'POST', {
      code: PAIR_CODE,
      deviceName: '手机',
      padding: 'x'.repeat(MAX_REQUEST_BYTES + 10),
    })
    expect(tooLarge.status).toBe(413)

    const onlineId = (await deviceStore.list())[0]!.id
    expect(gateway?.isDeviceOnline(onlineId)).toBe(false)
    const stream = openEventStream(token)
    await stream.ready
    expect(gateway?.isDeviceOnline(onlineId)).toBe(true)
    router.emit('server.evt', { targetId: 'local', name: 'term.data', payload: { termId: 't1', seq: 1, data: 'dGVzdA==' } })
    router.emit('target.state', { id: 'local', state: 'ready' })
    expect(await stream.event).toEqual({
      name: 'target.state',
      payload: { id: 'local', state: 'ready' },
    })
    stream.close()

    const rawDevices = await readFile(deviceFilePath(mobileDirectory(userData)), 'utf8')
    expect(rawDevices).not.toContain(token)
    expect(rawDevices).toContain(hashToken(token))

    const devices = await deviceStore.list()
    const deviceId = devices[0]?.id
    if (!deviceId) throw new Error('配对后缺少设备 id')
    await deviceStore.revoke(deviceId)
    gateway?.disconnectDevice(deviceId)
    expect(gateway?.isDeviceOnline(deviceId)).toBe(false)
    const revoked = await requestJson('/rpc', 'POST', { method: 'targets.list', params: {} }, token)
    expect(revoked.status).toBe(401)
  }, 20_000)

  it('兼容缺少预览方法的目标服务，已配对手机能打开安装包预览', async () => {
    const { token, device } = await deviceStore.add({ name: '预览测试手机', ip: '127.0.0.1', now })
    const path = '/project/legacy-installer.exe'
    handleProjectRead = (params) => {
      expect(params).toMatchObject({ root: '/project', path: 'legacy-installer.exe', offset: 0 })
      return { content: 'TVoAAA==', size: 4, length: 4, version: 'fixture' }
    }
    try {
      const preview = await requestJson('/rpc', 'POST', {
        method: 'server.req', params: { targetId: 'local', method: 'fs.read', params: { path, length: 512 * 1024 } },
      }, token)
      expect(preview.status).toBe(200)
      expect(preview.json()).toMatchObject({ path, size: 4, content: '', binary: true })
    } finally {
      handleProjectRead = undefined
      await deviceStore.revoke(device.id)
      gateway?.disconnectDevice(device.id)
    }
  })

  it('网页通过同源 Cookie 配对、恢复、读取事件和撤销，Android 接口仍使用 Bearer', async () => {
    const origin = 'https://qingcode.example.test'
    const host = { Host: 'qingcode.example.test' }
    const code = { code: PAIR_CODE, deviceName: '浏览器测试' }
    const body = { method: 'targets.list' }
    const get = (path: string, headers: Record<string, string> = host) => requestJson(path, 'GET', undefined, undefined, headers)
    const post = (path: string, params: unknown, headers: Record<string, string>) => requestJson(path, 'POST', params, undefined, headers)
    expect((await get('/web/')).status).toBe(404)
    gateway?.setWebOrigin(origin)
    try {
      const page = await get('/web/')
      expect(page.status).toBe(200)
      expect(page.text).toContain('<title>QingCode</title>')
      expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'")
      // iOS WebKit 在 no-referrer 下同源 POST 只发 Origin: null。
      expect(page.headers['referrer-policy']).toBe('same-origin')
      expect(page.headers['content-security-policy']).toContain("script-src 'self'")
      const preview = await get('/web/html-preview')
      expect(preview.status).toBe(200)
      expect(preview.headers['content-security-policy']).toContain("sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'")
      expect(preview.headers['content-security-policy']).not.toContain('allow-same-origin')
      expect(preview.text).toContain('qn-html-preview')
      const homeIcon = await get('/web/icon-home.png')
      expect(homeIcon.status).toBe(200)
      expect(homeIcon.headers['content-type']).toBe('image/png')
      expect((await get('/web/icon-other.png')).status).toBe(404)
      const asset = '/web/assets/index-example.js'
      const gzip = await get(asset, { ...host, 'Accept-Encoding': 'br, gzip' })
      expect(gzip.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'Accept-Encoding' })
      expect(gunzipSync(gzip.bytes).toString()).toBe('export const example = true')
      const plain = await get(asset, { ...host, 'Accept-Encoding': 'gzip;q=0, *;q=1' })
      expect(plain.headers['content-encoding']).toBeUndefined()
      expect(plain.text).toBe('export const example = true')
      expect((await get('/web')).headers.location).toBe('/web/')
      expect((await get('/web/', { Host: 'other.example.test' })).status).toBe(404)
      expect((await get('/web/probe', { Host: 'other.example.test' })).status).toBe(404)
      expect((await get('/web/probe')).json()).toMatchObject({ fingerprint: certificate?.fingerprint })
      expect((await get('/web/session')).status).toBe(401)
      expect((await get('/web/push')).status).toBe(401)
      expect((await post('/web/session', code, { ...host, Origin: 'https://other.example.test' })).status).toBe(403)

      const mismatch = await post('/web/session', { ...code, fingerprint: 'ab'.repeat(32) }, { ...host, Origin: origin })
      expect(mismatch.status).toBe(409)
      expect(mismatch.headers['set-cookie']).toBeUndefined()
      const paired = await post('/web/session', { ...code, fingerprint: certificate!.fingerprint }, { ...host, Origin: origin })
      expect(paired.status).toBe(200)
      const session = paired.json() as { id: string }
      expect(session).toMatchObject({ id: expect.any(String), desktopName: '测试电脑', fingerprint: certificate?.fingerprint })
      expect(session).not.toHaveProperty('token')
      const cookie = paired.headers['set-cookie']?.[0]
      expect(cookie).toMatch(/^__Host-qn-mobile=[a-f0-9]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+$/)
      const web = { ...host, Cookie: cookie!.split(';')[0]!, 'X-QingCode-Device': session.id }
      const writable = { ...web, Origin: origin }
      expect((await get('/web/session', web)).json()).toEqual({ ...session, historyKey: expect.any(String) })
      expect((await get('/web/push', web)).json()).toEqual({ publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/), enabled: false })
      expect((await post('/rpc', body, writable)).status).toBe(401)
      expect((await post('/web/rpc', body, web)).status).toBe(403)
      expect((await post('/web/rpc', body, { ...writable, 'X-QingCode-Device': 'another-tab' })).status).toBe(401)
      expect((await post('/web/rpc', body, writable)).json()).toEqual([LOCAL_TARGET])
      expect((await post('/web/rpc', { method: 'targets.remove' }, writable)).status).toBe(403)
      expect((await post('/web/rpc', SANDBOX_IMAGE_REQUEST, writable)).json()).toBe(SANDBOX_IMAGE_SRC)

      const stream = openEventStream('', (event) => event.name === 'target.state', web)
      try {
        await stream.ready
        router.emit('target.state', { id: 'local', state: 'ready' })
        await expect(stream.event).resolves.toEqual({ name: 'target.state', payload: { id: 'local', state: 'ready' } })
      } finally {
        stream.close()
      }

      await deviceStore.revoke(session.id)
      gateway?.disconnectDevice(session.id)
      expect((await post('/web/rpc', body, writable)).status).toBe(401)
      expect((await get('/web/session', web)).status).toBe(401)

      const pairedAgain = await post('/web/session', code, { ...host, Origin: origin })
      const renewed = { ...writable, Cookie: pairedAgain.headers['set-cookie']![0]!.split(';')[0]!,
        'X-QingCode-Device': (pairedAgain.json() as { id: string }).id }
      const signOut = await requestJson('/web/session', 'DELETE', undefined, undefined, renewed)
      expect(signOut.status).toBe(200)
      expect(signOut.headers['set-cookie']?.[0]).toContain('Max-Age=0')
      expect((await get('/web/session', renewed)).status).toBe(401)
    } finally {
      gateway?.setWebOrigin('')
    }
  })

  it('完整工作台需要单独授权和加密地址，收回授权后立即断开', async () => {
    const origin = 'https://qingcode.example.test'
    const host = { Host: 'qingcode.example.test' }
    gateway!.setWebOrigin(origin)
    try {
      const paired = await requestJson('/web/session', 'POST', { code: PAIR_CODE, deviceName: '浏览器' }, undefined, { ...host, Origin: origin })
      const { id, workbench } = paired.json() as { id: string; workbench: string }
      expect(workbench).toBe('denied')
      const web = { ...host, Cookie: paired.headers['set-cookie']![0]!.split(';')[0]!, 'X-QingCode-Device': id }
      const get = (path: string, headers: Record<string, string> = web) => requestJson(path, 'GET', undefined, undefined, headers)
      const send = (headers: Record<string, string>) => requestJson('/web/workbench/send', 'POST',
        { session: 'missing', batch: 1, received: 0, messages: [] }, undefined, headers)

      // 已配对但未授权：页面回到手机界面，接口拒绝。
      expect((await get('/web/workbench/')).headers.location).toBe('/web/')
      expect((await get('/web/workbench/events')).status).toBe(403)
      expect((await send({ ...web, Origin: origin })).status).toBe(403)

      expect(await deviceStore.setWorkbench(id, true)).toBe(true)
      expect((await get('/web/session')).json()).toMatchObject({ workbench: 'ready' })
      const page = await get('/web/workbench/')
      expect(page.text).toContain('工作台')
      expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'")
      expect((await get('/web/workbench/', host)).headers.location).toBe('/web/')
      expect((await get('/web/workbench/assets/index-a1.js', host)).text).toBe('export {}')
      expect((await get('/web/workbench/assets/..%2findex.html', host)).status).toBe(404)
      expect((await get('/web/workbench/events', { ...web, 'X-QingCode-Device': 'other' })).status).toBe(401)
      expect((await send(web)).status).toBe(403)
      expect((await send({ ...web, Origin: 'https://other.example.test' })).status).toBe(403)
      expect((await send({ ...web, Origin: origin })).status).toBe(410)

      // WebSocket 不受同源策略保护，来源、设备和授权都要核对。
      const upgrade = (query: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
        const req = httpsRequest(httpsOptions(`/web/workbench/events?${query}`, 'GET', { ...headers,
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64') }))
        req.on('response', (res) => { res.resume(); resolve(res.statusCode!) })
        req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode!) })
        req.on('error', reject)
        req.end()
      })
      const socketHeaders = { ...host, Cookie: web.Cookie, Origin: origin }
      expect(await upgrade(`device=${id}`, { ...host, Cookie: web.Cookie })).toBe(403)
      expect(await upgrade(`device=${id}`, { ...socketHeaders, Origin: 'https://other.example.test' })).toBe(403)
      expect(await upgrade('device=other', socketHeaders)).toBe(401)
      expect(await upgrade(`device=${id}`, { ...host, Origin: origin })).toBe(401)
      expect(await upgrade(`device=${id}&session=missing&received=0`, socketHeaders)).toBe(410)
      expect(await upgrade(`device=${id}`, socketHeaders)).toBe(101)
      await vi.waitFor(() => expect(gateway!.isDeviceOnline(id)).toBe(false))
      gateway!.closeDeviceWorkbench(id)
      disposeWorkbench.mockClear()

      const stream = get('/web/workbench/events')
      await vi.waitFor(() => expect(gateway!.isDeviceOnline(id)).toBe(true))
      await deviceStore.setWorkbench(id, false)
      expect(await upgrade(`device=${id}`, socketHeaders)).toBe(403)
      gateway!.closeDeviceWorkbench(id)
      expect(JSON.parse((await stream).text.split('\n')[0]!)).toEqual({ session: expect.stringMatching(/^[a-f0-9]{32}$/) })
      expect(disposeWorkbench).toHaveBeenCalledOnce()

      // 明文地址即使已授权也不开放。
      await deviceStore.setWorkbench(id, true)
      gateway!.setWebOrigin('http://qingcode.example.test')
      const insecure = await requestJson('/web/session', 'POST', { code: PAIR_CODE, deviceName: '明文' }, undefined, { ...host, Origin: 'http://qingcode.example.test' })
      const plain = insecure.json() as { id: string }
      await deviceStore.setWorkbench(plain.id, true)
      const cookie = { ...host, Cookie: insecure.headers['set-cookie']![0]!.split(';')[0]!, 'X-QingCode-Device': plain.id }
      expect((await get('/web/session', cookie)).json()).toMatchObject({ workbench: 'insecure' })
      expect((await get('/web/workbench/events', cookie)).status).toBe(403)
    } finally {
      gateway!.setWebOrigin('')
    }
  })

  it('网页版资源缺失时显示 503 提示页，资源请求仍返回 JSON', async () => {
    const host = { Host: 'qingcode.example.test' }
    const index = join(userData, 'web', 'index.html')
    const backup = `${index}.backup`
    await rename(index, backup)
    gateway!.setWebOrigin('https://qingcode.example.test')
    try {
      const page = await requestJson('/web/', 'GET', undefined, undefined, host)
      expect(page.status).toBe(503)
      expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
      expect(page.text).toContain('手机网页版资源暂不可用')
      const asset = await requestJson('/web/assets/index-missing.js', 'GET', undefined, undefined, host)
      expect(asset.status).toBe(404)
      expect(asset.json()).toMatchObject({ error: { code: 'web_unavailable' } })
    } finally {
      gateway!.setWebOrigin('')
      await rename(backup, index)
    }
  })

  it('只向手机转发用户交互，并且回复必须属于同一目标和 Agent 的审批', async () => {
    const { token } = await deviceStore.add({ name: '审批测试手机', ip: '127.0.0.1', now })
    const reply = (agent: string, id: number, result: unknown) => requestJson('/rpc', 'POST', {
      method: 'codex.send', params: { targetId: 'local', agent, msg: { id, result } },
    }, token)
    const auth = { targetId: 'local', agent: 'codex' as const, seq: 1,
      msg: { id: 19, method: 'account/chatgptAuthTokens/refresh', params: {} } }
    router.emit('codex.recv', auth)
    expect(mobileEventFromRouter('codex.recv', auth)).toBeNull()
    expect((await reply('codex', 19, { decision: 'accept' })).status).toBe(403)
    const approval = { ...auth, seq: 2, msg: { id: 20, method: 'item/fileChange/requestApproval', params: { threadId: 't' } } }
    router.emit('codex.recv', approval)
    expect((await reply('claude', 20, { decision: 'decline' })).status).toBe(403)
    expect((await reply('codex', 20, { decision: 'decline', authToken: 'synthetic-marker' })).status).toBe(400)
    expect((await reply('codex', 20, { decision: 'decline' })).status).toBe(200)
    expect(lastCodexSend).toMatchObject({ msg: { id: 20, result: { decision: 'decline' } } })
    const guarded = (qingcodeNotification: unknown) => requestJson('/rpc', 'POST', {
      method: 'codex.send', params: { targetId: 'local', agent: 'codex',
        msg: { id: 20, result: { decision: 'decline' }, qingcodeNotification } },
    }, token)
    expect((await guarded({ seq: '2' })).status).toBe(400)
    expect((await guarded({ instance: 'current', seq: 2, raw: 'private' })).status).toBe(200)
    expect(lastCodexSend).toMatchObject({ msg: { qingcodeNotification: { instance: 'current', seq: 2 } } })
    expect(JSON.stringify(lastCodexSend)).not.toContain('private')
    router.emit('codex.recv', { ...approval, seq: 3, msg: { method: 'serverRequest/resolved', params: { requestId: 20 } } })
    expect((await reply('codex', 20, { decision: 'accept' })).status).toBe(403)
  })

  it('网页和 Android 的并发配对共享失败次数，锁定后不延长等待时间', async () => {
    const origin = 'https://qingcode.example.test'
    const web = { Host: new URL(origin).host, Origin: origin }
    gateway?.setWebOrigin(origin)
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    let reads = 0
    readPairingCode = async () => {
      reads += 1
      await barrier
      return PAIR_CODE
    }
    const requests = Promise.all(Array.from({ length: 12 }, (_, index) => index % 2
      ? requestJson('/web/session', 'POST', { code: 'WrongCode' }, undefined, web)
      : requestJson('/pair', 'POST', { code: 'WrongCode' })))
    try {
      try {
        await vi.waitFor(() => expect(reads).toBe(12), { timeout: 3000 })
      } finally {
        release()
      }
      const responses = await requests
      expect(responses.filter(({ status }) => status === 401)).toHaveLength(9)
      expect(responses.filter(({ status }) => status === 429)).toHaveLength(3)
      now += 599_999
      const locked = await requestJson('/web/session', 'POST', { code: PAIR_CODE }, undefined, web)
      expect(locked.status).toBe(429)
      expect(locked.headers['retry-after']).toBe('1')
      now += 1
      expect((await requestJson('/web/session', 'POST', { code: PAIR_CODE }, undefined, web)).status).toBe(200)
    } finally {
      readPairingCode = undefined
      gateway?.setWebOrigin('')
    }
  })

  it('浏览器和 Android 共用一个端口，明文只开放网页且可单独关闭', async () => {
    const httpPort = gateway!.boundPort!
    const origin = `http://127.0.0.1:${httpPort}`
    const send = (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) =>
      requestJson(path, method, body, undefined, headers, httpPort)
    await expect(send('/web/')).rejects.toThrow()
    gateway!.configureWebHttp(true)
    try {
      expect((await send('/web/')).status).toBe(200)
      expect((await send('/web/', 'GET', undefined, { Host: `other.example.test:${httpPort}` })).status).toBe(404)
      expect((await send('/web/probe')).json()).toMatchObject({ fingerprint: certificate?.fingerprint })
      expect((await send('/probe')).status).toBe(404)
      expect((await send('/web/events')).status).toBe(401)
      expect((await send('/web/rpc', 'POST', { method: 'targets.list' }, { Origin: origin })).status).toBe(401)
      expect((await send('/web/session', 'POST', { code: 'WrongCode' }, { Origin: origin })).status).toBe(401)

      const login = await send('/web/session', 'POST', { code: PAIR_CODE, deviceName: '浏览器 HTTP' }, { Origin: origin })
      expect(login.status).toBe(200)
      const session = login.json() as { id: string }
      const cookie = login.headers['set-cookie']?.[0]
      expect(cookie).toMatch(new RegExp(`^qn-mobile-${httpPort}=[a-f0-9]{64}; Path=/web; HttpOnly; SameSite=Strict; Max-Age=\\d+$`))
      const headers = { Cookie: cookie!.split(';')[0]!, 'X-QingCode-Device': session.id, Origin: origin }
      expect((await send('/web/session', 'GET', undefined, headers)).json()).toEqual(session)
      expect((await send('/web/push', 'GET', undefined, headers)).status).toBe(404)
      expect((await send('/web/rpc', 'POST', { method: 'targets.list' }, headers)).json()).toEqual([LOCAL_TARGET])
      const logout = await send('/web/session', 'DELETE', undefined, headers)
      expect(logout.status).toBe(200)
      expect(logout.headers['set-cookie']?.[0]).toContain('Max-Age=0')
      expect((await send('/web/session', 'GET', undefined, headers)).status).toBe(401)

      const external = { Host: 'qingcode.example.test', Origin: 'http://qingcode.example.test' }
      gateway?.setWebOrigin(external.Origin)
      expect((await send('/web/', 'GET', undefined, external)).status).toBe(200)
      expect((await requestJson('/web/', 'GET', undefined, undefined, external)).status).toBe(200)
    } finally {
      gateway?.setWebOrigin('')
      gateway?.configureWebHttp(false)
    }
    await expect(send('/web/')).rejects.toThrow()
    expect((await requestJson('/probe', 'GET')).status).toBe(200)
  })

  it('同一个 TCP 转发端口承载 App 的 TLS 和网页 HTTP，IP 入口可自动识别', async () => {
    const sockets = new Set<Socket>()
    const proxy = createTcpServer((client) => {
      const upstream = connectTcp(port, '127.0.0.1')
      for (const [source, peer] of [[client, upstream], [upstream, client]] as const) {
        sockets.add(source)
        source.on('error', () => peer.destroy())
        source.once('close', () => { sockets.delete(source); peer.destroy() })
      }
      upstream.pipe(client)
      // TCP 不保证完整转发首个报文，拆开首字节验证两种协议都能接续。
      client.once('data', (chunk: Buffer) => {
        client.pause()
        upstream.write(chunk.subarray(0, 1))
        setTimeout(() => {
          if (upstream.destroyed) return
          upstream.write(chunk.subarray(1))
          client.pipe(upstream)
        }, 10)
      })
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('测试转发端口不可用')
    const remotePort = address.port
    const host = `frp.example.test:${remotePort}`
    const origin = `http://${host}`
    const web = { Host: host }
    try {
      gateway!.configureWebHttp(true)
      const ipWeb = { Host: `203.0.113.31:${remotePort}` }
      const ipOrigin = `http://${ipWeb.Host}`
      const ipRequest = (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) =>
        requestJson(path, method, body, undefined, { ...ipWeb, ...headers }, remotePort)
      expect((await ipRequest('/web')).headers.location).toBe('/web/')
      expect((await ipRequest('/web/')).status).toBe(200)
      expect((await requestJson('/web/probe', 'GET', undefined, undefined, { Host: `[2001:db8::31]:${remotePort}` }, remotePort)).status).toBe(200)
      const code = { code: PAIR_CODE }
      expect((await ipRequest('/web/session', 'POST', code, { Origin: origin })).status).toBe(403)
      const ipPair = await ipRequest('/web/session', 'POST', code, { Origin: ipOrigin })
      expect(ipPair.status).toBe(200)
      const ipCookie = ipPair.headers['set-cookie']![0]!
      expect(ipCookie.startsWith(`qn-mobile-${remotePort}=`)).toBe(true)
      const ipSession = ipPair.json() as { id: string }
      const ipHeaders = { Cookie: ipCookie.split(';')[0]!, 'X-QingCode-Device': ipSession.id, Origin: ipOrigin }
      expect((await ipRequest('/web/rpc', 'POST', { method: 'targets.list' }, ipHeaders)).json()).toEqual([LOCAL_TARGET])
      expect((await ipRequest('/web/session', 'DELETE', undefined, ipHeaders)).status).toBe(200)

      const pageError = await requestJson('/web', 'GET', undefined, undefined, web, remotePort)
      expect(pageError.status).toBe(404)
      expect(pageError.headers).toMatchObject({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      expect(pageError.headers.location).toBeUndefined()
      expect(pageError.text).toContain('无法从此地址打开手机网页版')
      expect(pageError.text).toContain('网页版外部地址')
      const head = await requestJson('/web/', 'HEAD', undefined, undefined, web, remotePort)
      expect(head.status).toBe(404)
      expect(head.headers['content-length']).toBe(pageError.headers['content-length'])
      expect(head.text).toBe('')
      const english = await requestJson('/web/', 'GET', undefined, undefined, { ...web, 'Accept-Language': 'en-US,zh;q=0.5' }, remotePort)
      expect(english.text).toContain('<html lang="en">')
      expect(english.text).toContain('The mobile web app is unavailable at this address')
      const apiError = await requestJson('/web/probe', 'GET', undefined, undefined, { ...web, 'X-Forwarded-Host': ipWeb.Host }, remotePort)
      expect(apiError.status).toBe(404)
      expect(apiError.json()).toMatchObject({ error: { code: 'not_found' } })
      gateway!.configureWebHttp(true, [host])
      const [page, probe] = await Promise.all([
        requestJson('/web', 'GET', undefined, undefined, web, remotePort),
        requestJson('/probe', 'GET', undefined, undefined, web, undefined, remotePort),
      ])
      expect(page.headers.location).toBe('/web/')
      expect(probe.json()).toMatchObject({ fingerprint: certificate?.fingerprint })
      const paired = await requestJson('/web/session', 'POST', { code: PAIR_CODE }, undefined, { ...web, Origin: origin }, remotePort)
      expect(paired.status).toBe(200)
      const cookie = paired.headers['set-cookie']?.[0]?.split(';')[0]
      const { id } = paired.json() as { id: string }
      const headers = { ...web, Cookie: cookie!, 'X-QingCode-Device': id, Origin: origin }
      expect((await requestJson('/web/rpc', 'POST', { method: 'targets.list' }, undefined, headers, remotePort)).json()).toEqual([LOCAL_TARGET])
      expect((await requestJson('/web/session', 'DELETE', undefined, undefined, headers, remotePort)).status).toBe(200)
    } finally {
      gateway?.configureWebHttp(false)
      const closed = new Promise<void>((resolve) => proxy.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    }
  })

  it.each(['http', 'https'] as const)('经 %s 下载项目原文件，票据仅限当前浏览器设备使用一次', async (scheme) => {
    if (scheme === 'http') gateway!.configureWebHttp(true)
    const httpPort = scheme === 'http' ? gateway!.boundPort! : undefined
    const host = httpPort ? `127.0.0.1:${httpPort}` : 'qingcode.example.test'
    const origin = `${scheme}://${host}`
    if (scheme === 'https') gateway!.setWebOrigin(origin)
    const send = (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) =>
      requestJson(path, method, body, undefined, { Host: host, ...headers }, httpPort)
    const pair = async () => {
      const response = await send('/web/session', 'POST', { code: PAIR_CODE }, { Origin: origin })
      expect(response.status).toBe(200)
      const { id } = response.json() as { id: string }
      return { id, cookie: response.headers['set-cookie']![0]!.split(';')[0]! }
    }
    const file = { targetId: 'local', projectId: 'test-project', path: '文档/原始 x.bin' }
    const original = Buffer.from(Array.from({ length: 610_123 }, (_, index) => index % 251))
    const reads: number[] = []
    let version = '1'
    handleProjectRead = (params) => {
      expect(params.root).toBe('/project')
      if (params.path === '../other') throw new RouterError('params', '请使用项目内的相对路径')
      expect([file.path, '空文件']).toContain(params.path)
      const data = params.path === '空文件' ? Buffer.alloc(0) : original
      const offset = Number(params.offset)
      reads.push(offset)
      const chunk = data.subarray(offset, offset + Number(params.length))
      return { content: chunk.toString('base64'), size: data.length, length: chunk.length, version }
    }
    try {
      const owner = await pair()
      const other = await pair()
      const headers = { Origin: origin, Cookie: owner.cookie, 'X-QingCode-Device': owner.id }
      expect((await send('/web/download', 'POST', file, { Origin: origin })).status).toBe(401)
      expect((await send('/web/download', 'POST', file, { ...headers, Origin: 'https://other.example.test' })).status).toBe(403)
      expect((await send('/web/download', 'POST', { ...file, projectId: 'other' }, headers)).status).toBe(404)
      expect((await send('/web/download', 'POST', { ...file, path: '../other' }, headers)).status).toBe(400)
      const prepare = async (path = file.path) => {
        const response = await send('/web/download', 'POST', { ...file, path, root: '/attempted-override' }, headers)
        expect(response.status).toBe(200)
        return (response.json() as { path: string }).path
      }
      const url = await prepare()
      expect(url).toMatch(/^\/web\/download\/[a-f0-9]{48}$/)
      expect((await send(url)).status).toBe(401)
      expect((await send(url, 'GET', undefined, { Cookie: other.cookie })).status).toBe(404)
      const download = await send(url, 'GET', undefined, { Cookie: owner.cookie })
      expect(download.status).toBe(200)
      expect(download.headers['content-disposition']).toContain("filename*=UTF-8''%E5%8E%9F%E5%A7%8B%20x.bin")
      expect(download.headers['content-length']).toBe(String(original.length))
      expect(download.bytes.equals(original)).toBe(true)
      expect(reads).toEqual([0, 0, 262_144, 524_288, original.length])
      expect((await send(url, 'GET', undefined, { Cookie: owner.cookie })).status).toBe(404)

      const empty = await send(await prepare('空文件'), 'GET', undefined, { Cookie: owner.cookie })
      expect(empty.status).toBe(200)
      expect(empty.bytes.length).toBe(0)
      const stale = await prepare()
      version = '2'
      expect((await send(stale, 'GET', undefined, { Cookie: owner.cookie })).status).toBe(409)
      const expired = await prepare()
      now += 120_001
      expect((await send(expired, 'GET', undefined, { Cookie: owner.cookie })).status).toBe(404)
      const revoked = await prepare()
      await deviceStore.revoke(owner.id)
      gateway!.disconnectDevice(owner.id)
      expect((await send(revoked, 'GET', undefined, { Cookie: owner.cookie })).status).toBe(401)
      await deviceStore.revoke(other.id)
      gateway!.disconnectDevice(other.id)
    } finally {
      handleProjectRead = undefined
      if (scheme === 'http') gateway!.configureWebHttp(false)
      else gateway!.setWebOrigin('')
    }
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 手机请求丢失回包时只用匹配的会话与消息确认', async agent => {
    const { token } = await deviceStore.add({ name: '回执测试手机', ip: '127.0.0.1', now })
    const clientId = 'test-delivery'
    handleCodexRequest = ({ targetId }) => {
      const emit = (id: string, threadId: string, source: typeof agent, client: string, seq: number) =>
        router.emit('codex.recv', { targetId, agent: source, seq, msg: { method: 'turn/completed', params: {
          threadId, turn: { id, status: 'completed', items: [{ type: 'userMessage', clientId: client, content: ['private'] }] },
        } } })
      emit('wrong-agent', 't', agent === 'pi' ? 'codex' : 'pi', clientId, 1)
      emit('wrong-thread', 'other', agent, clientId, 2)
      emit('wrong-user', 't', agent, 'other', 3)
      emit('confirmed', 't', agent, clientId, 4)
    }
    try {
      const response = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
        targetId: 'local', agent, replyViaHttp: true,
        msg: { id: 'original', method: 'turn/start', params: { threadId: 't', input: [], clientUserMessageId: clientId } },
      } }, token)
      expect(response.json()).toEqual({ reply: { id: 'original', result: { turn: { id: 'confirmed', status: 'completed' } } } })
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('没有事件流时也能通过 HTTPS 确认该轮已提交', async () => {
    const { token } = await deviceStore.add({ name: '发送测试手机', ip: '127.0.0.1', now })
    const turn = { id: 'turn-1', status: 'inProgress' }
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id } = msg as { id: string }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, result: { turn } } })
    }
    try {
      const result = await requestJson('/rpc', 'POST', { method: 'mobile.turn.start', params: {
        targetId: 'local', agent: 'codex', accessMode: 'auto', replyViaHttp: true,
        msg: { id: 'turn-request', method: 'turn/start', params: { threadId: 'thread', input: [] } },
      } }, token)
      expect(result.status).toBe(200)
      expect(result.json()).toEqual({ reply: { id: 'turn-request', result: { turn } } })
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('Codex、Claude 和 pi 都可在事件流断开时通过 HTTP 返回新对话', async () => {
    const { token } = await deviceStore.add({ name: '新建测试手机', ip: '127.0.0.1', now })
    const created = vi.fn()
    handleCodexRequest = ({ targetId, agent, msg }) => {
      created(agent)
      const { id } = msg as { id: string }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, result: { thread: { id: `${agent}-new` } } } })
    }
    try {
      for (const agent of ['codex', 'claude', 'pi'] as const) {
        const id = `${agent}-request`
        const result = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
          targetId: 'local', agent, replyViaHttp: true,
          msg: { id, method: 'thread/start', params: { cwd: '/project' } },
        } }, token)
        expect(result.status).toBe(200)
        expect(result.json()).toEqual({ reply: { id, result: { thread: { id: `${agent}-new` } } } })
      }
      expect(created.mock.calls).toEqual([['codex'], ['claude'], ['pi']])
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('对话控制请求在事件流中断后仍返回 Agent 的成功或拒绝结果', async () => {
    const { device, token } = await deviceStore.add({ name: '控制测试手机', ip: '127.0.0.1', now })
    const stream = openEventStream(token)
    void stream.event.catch(() => undefined)
    const error = { code: -32602, message: '当前轮次已变化' }
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id, method } = msg as { id: string; method: string }
      if (method === 'turn/steer') gateway!.disconnectDevice(device.id)
      const response = method === 'turn/interrupt' ? { error } : { result: {} }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, ...response } })
    }
    try {
      await stream.ready
      for (const [agent, method, params, expected] of [
        ['codex', 'turn/steer', { expectedTurnId: 'turn', input: [] }, { result: {} }],
        ['pi', 'turn/interrupt', { turnId: 'turn' }, { error }],
        ['pi', 'thread/compact/start', { instructions: '重点' }, { result: {} }],
        ['claude', 'qingcode/backgroundTasks/stop', { taskId: 'build' }, { result: {} }],
      ] as const) {
        const id = `${method}-request`
        const result = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
          targetId: 'local', agent, replyViaHttp: true,
          msg: { id, method, params: { threadId: 'thread', ...params } },
        } }, token)
        expect(result.status).toBe(200)
        expect(result.json()).toEqual({ reply: { id, ...expected } })
      }
    } finally {
      stream.close()
      handleCodexRequest = undefined
    }
  })

  it('目标重启会暂停代发，新版收回支持重试和确认，旧会话不能再入队', async () => {
    const { token } = await deviceStore.add({ name: '代发重连手机', ip: '127.0.0.1', now })
    const settings = await requestJson('/rpc', 'POST', { method: 'mobile.agents' }, token)
    const { queueSession: session } = settings.json() as { queueSession: string }
    expect(session).toMatch(/^[0-9a-f-]{36}$/)
    const address = { targetId: 'relay-restarting-target', agent: 'pi', threadId: 'queued-restarting-thread' }
    const put = (id: string) => requestJson('/rpc', 'POST', { method: 'mobile.queue.put', params: {
      ...address, session, id, running: true, activeTurnId: 'previous', request: { method: 'codex.send', params: {
        targetId: address.targetId, agent: address.agent,
        msg: { method: 'turn/start', params: { threadId: address.threadId, input: [] } },
      } },
    } }, token)
    expect((await put('queued')).status).toBe(200)
    const status = (auth = token) => requestJson('/rpc', 'POST', { method: 'mobile.queue.status', params: { session } }, auth)
    expect((await status()).json()).toEqual({ queues: [{ ...address, session, sentIds: [], remaining: 1 }] })
    const another = await deviceStore.add({ name: '另一台手机', ip: '127.0.0.1', now })
    expect((await status(another.token)).status).toBe(409)
    router.emit('target.state', { id: address.targetId, state: 'error' })
    router.emit('server.evt', { targetId: address.targetId, name: 'server.restarted', payload: {} })
    router.emit('target.state', { id: address.targetId, state: 'ready' })

    const take = () => requestJson('/rpc', 'POST', { method: 'mobile.queue.take', params: { session } }, token)
    const result = await take()
    expect(result.json()).toEqual({ queues: [{ ...address, sentIds: [], error: '上一轮未完成，队列已暂停' }], nextSession: expect.any(String) })
    expect((await status()).status).toBe(409)
    expect((await put('late')).status).toBe(409)
    expect((await take()).json()).toEqual(result.json())
    expect((await requestJson('/rpc', 'POST', { method: 'mobile.queue.ack', params: { session } }, token)).status).toBe(200)
    expect((await take()).status).toBe(409)
  })

  it('新建和首发的回执独立于 HTTP，能按配对设备找回并阻止重复提交', async () => {
    const { token } = await deviceStore.add({ name: '离线新建手机', ip: '127.0.0.1' })
    const another = await deviceStore.add({ name: '备用手机', ip: '127.0.0.1' })
    const operationId = randomUUID()
    const firstSendId = randomUUID()
    const create = {
      method: 'codex.send', params: {
        targetId: 'local', agent: 'codex', projectId: 'test-project', operationId, replyViaHttp: true,
        msg: { id: 'create-1', method: 'thread/start', params: { cwd: '/project' } },
      },
    }
    const firstSend = {
      method: 'mobile.turn.start', params: {
        targetId: 'local', agent: 'codex', projectId: 'test-project', operationId: firstSendId,
        creationOperationId: operationId, replyViaHttp: true, accessMode: 'auto', inheritAccess: true,
        msg: { id: 'send-1', method: 'turn/start', params: {
          threadId: 'created-offline', input: [{ type: 'text', text: '首条测试消息' }], clientUserMessageId: firstSendId,
        } },
      },
    }
    const post = (body: unknown, device = token) => requestJson('/rpc', 'POST', body, device)
    const get = (id: string, device = token) => post({ method: 'mobile.operation.get', params: { operationId: id } }, device)
    const forwarded: BackendParams<'codex.send'>[] = []
    handleCodexRequest = (request) => { forwarded.push(request) }
    const abandonedRequests: Array<() => Promise<void>> = []
    const postWithLostReply = (rpc: unknown) => {
      const body = JSON.stringify(rpc)
      const request = httpsRequest(httpsOptions('/rpc', 'POST', { Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }))
      request.on('error', () => undefined)
      const closed = new Promise<void>((resolve) => { request.once('close', resolve) })
      request.end(body)
      const abandon = () => { request.destroy(); return closed }
      abandonedRequests.push(abandon)
      return abandon
    }
    const abandonCreate = postWithLostReply(create)
    try {
      await vi.waitFor(() => expect(forwarded).toHaveLength(1))
      await abandonCreate()
      expect((await get(operationId)).json()).toEqual({ state: 'pending' })
      expect((await get(operationId, another.token)).json()).toEqual({ state: 'missing' })
      const created = { id: 'created-offline', cwd: '/project' }
      const sendReply = ({ msg }: BackendParams<'codex.send'>, result: unknown) =>
        router.emit('codex.recv', { targetId: 'local', agent: 'codex', seq: null, msg: { id: (msg as { id: string }).id, result } })
      sendReply(forwarded[0]!, { thread: { ...created, turns: [] } })
      await vi.waitFor(async () => expect((await get(operationId)).json()).toEqual({ state: 'confirmed',
        reply: { id: 'create-1', result: { thread: created } } }))
      expect((await post({ ...create, params: { ...create.params,
        msg: { ...create.params.msg, id: 'create-2' } } })).json()).toEqual({ reply: { id: 'create-2', result: { thread: created } } })
      expect((await post({ ...create, params: { ...create.params, projectId: 'other-project' } })).status).toBe(409)
      expect((await post({ ...create, params: { ...create.params, operationId: randomUUID(),
        msg: { ...create.params.msg, params: { cwd: '/moved' } } } })).status).toBe(409)
      expect((await post(firstSend, another.token)).status).toBe(409)
      expect(forwarded).toHaveLength(1)

      const abandonSend = postWithLostReply(firstSend)
      await vi.waitFor(() => expect(forwarded).toHaveLength(2))
      await abandonSend()
      expect((await get(firstSendId)).json()).toEqual({ state: 'pending' })
      const retry = post({ ...firstSend, params: { ...firstSend.params, msg: { ...firstSend.params.msg, id: 'send-2' } } })
      expect(forwarded[1]).toMatchObject({ msg: { method: 'turn/start', params: {
        threadId: created.id, clientUserMessageId: firstSendId, sandboxPolicy: { type: 'workspaceWrite' },
      } } })
      const turn = { id: 'first-turn', status: 'inProgress' }
      sendReply(forwarded[1]!, { turn: { ...turn, items: [{ type: 'userMessage', content: '不可写入回执' }] } })
      await vi.waitFor(async () => expect((await get(firstSendId)).json()).toEqual({ state: 'confirmed',
        reply: { id: 'send-1', result: { turn } } }))
      expect((await retry).json()).toEqual({ reply: { id: 'send-2', result: { turn } } })
      expect((await get(firstSendId)).json()).toMatchObject({ state: 'confirmed', reply: { result: { turn } } })
      expect(forwarded).toHaveLength(2)
    } finally {
      await Promise.all(abandonedRequests.map((abandon) => abandon()))
      handleCodexRequest = undefined
    }
  })

  it('监听端口和证书不变时保留事件流及正在等待的代发队列', async () => {
    const { token } = await deviceStore.add({ name: '代发测试手机', ip: '127.0.0.1', now })
    const address = { targetId: 'local', agent: 'pi', threadId: 'queued-thread' }
    const added = await requestJson('/rpc', 'POST', { method: 'mobile.queue.put', params: {
      ...address, id: 'queued', running: true, request: { method: 'codex.send', params: {
        targetId: address.targetId, agent: address.agent,
        msg: { method: 'turn/start', params: { threadId: address.threadId, input: [] } },
      } },
    } }, token)
    expect(added.status).toBe(200)

    const stream = openEventStream(token)
    void stream.event.catch(() => undefined)
    try {
      await stream.ready
      await gateway!.start(port, certificate!)
      router.emit('target.state', { id: 'local', state: 'ready' })
      await expect(stream.event).resolves.toMatchObject({ name: 'target.state' })
      const taken = await requestJson('/rpc', 'POST', { method: 'mobile.queue.take' }, token)
      expect(taken.json()).toEqual({ queues: [{ ...address, sentIds: [] }] })
    } finally {
      stream.close()
    }
  })

  it('未信任项目在手机直发和交接后代发时都使用默认权限', async () => {
    const { token } = await deviceStore.add({ name: '权限测试手机', ip: '127.0.0.1', now })
    const address = { targetId: 'local', agent: 'codex', threadId: 'trust-thread' } as const
    const turnParams = { threadId: address.threadId, input: [] }
    const request = { method: 'mobile.turn.start', params: {
      ...address, accessMode: 'fullAccess', msg: { id: 'send', method: 'turn/start', params: turnParams },
    } }
    let cwd = '/project/src'
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id, method } = msg as { id: string; method: string }
      const result = method === 'thread/read'
        ? { thread: { id: address.threadId, cwd } }
        : { turn: { id: 'trust-new-turn', status: 'inProgress' } }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, result } })
    }
    try {
      const added = await requestJson('/rpc', 'POST', { method: 'mobile.queue.put', params: {
        ...address, id: 'trust-queued', activeTurnId: 'trust-previous', running: true, request,
      } }, token)
      expect(added.status).toBe(200)

      projectTrusted = false
      const direct = await requestJson('/rpc', 'POST', request, token)
      expect(direct.status).toBe(200)
      expect(lastCodexSend).toMatchObject({ msg: { method: 'turn/start', params: turnParams } })
      expect(lastCodexSend).toHaveProperty('msg.params', turnParams)
      const legacy = await requestJson('/rpc', 'POST', { method: 'codex.send', params: {
        ...address, msg: { ...request.params.msg, params: { ...turnParams, cwd: '/elsewhere' } },
      } }, token)
      expect(legacy.status).toBe(200)
      expect(lastCodexSend).toHaveProperty('msg.params', turnParams)

      router.emit('codex.recv', { ...address, seq: 20, msg: { method: 'turn/completed',
        params: { threadId: address.threadId, turn: { id: 'trust-previous', status: 'completed' } },
      } })
      const taken = await requestJson('/rpc', 'POST', { method: 'mobile.queue.take' }, token)
      expect(taken.json()).toEqual({ queues: [{ ...address, sentIds: ['trust-queued'] }] })
      expect(lastCodexSend).toHaveProperty('msg.params', turnParams)

      cwd = '/project-other'
      expect((await requestJson('/rpc', 'POST', request, token)).status).toBe(200)
      expect(lastCodexSend).toHaveProperty('msg.params.sandboxPolicy.type', 'dangerFullAccess')
    } finally {
      projectTrusted = true
      handleCodexRequest = undefined
    }
  })

  it('交接请求晚于目标完成事件时，网关仍代发排队消息', async () => {
    const { token } = await deviceStore.add({ name: '手机', ip: '127.0.0.1', now })
    const address = { targetId: 'local', agent: 'codex', threadId: 'handoff-after-completion' }
    router.emit('codex.recv', { targetId: 'local', seq: 21, msg: {
      method: 'turn/completed', params: { threadId: address.threadId, turn: { id: 'previous', status: 'completed' } },
    } })
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const request = msg as { id: string }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: {
        id: request.id, result: { turn: { id: 'new-turn', status: 'inProgress' } },
      } })
    }
    try {
      const added = await requestJson('/rpc', 'POST', { method: 'mobile.queue.put', params: {
        ...address, id: 'queued', running: true, activeTurnId: 'previous',
        request: { method: 'codex.send', params: { targetId: address.targetId, agent: address.agent, msg: {
          method: 'turn/start', params: { threadId: address.threadId, input: [{ type: 'text', text: '排队' }] },
        } } },
      } }, token)
      expect(added.status).toBe(200)
      const taken = await requestJson('/rpc', 'POST', { method: 'mobile.queue.take' }, token)
      expect(taken.json()).toEqual({ queues: [{ ...address, sentIds: ['queued'] }] })
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('撤销配对时只停止被撤销设备的待代发消息', async () => {
    const first = await deviceStore.add({ name: '手机 A', ip: '127.0.0.1', now })
    const second = await deviceStore.add({ name: '手机 B', ip: '127.0.0.1', now })
    const address = { targetId: 'local', agent: 'pi', threadId: 'revoke-queue-thread' }
    for (const { token, device } of [first, second]) {
      const added = await requestJson('/rpc', 'POST', { method: 'mobile.queue.put', params: {
        ...address, id: device.id, running: true, request: { method: 'codex.send', params: {
          targetId: address.targetId, agent: address.agent, msg: { method: 'turn/start', params: {
            threadId: address.threadId, input: [{ type: 'text', text: device.name }],
          } },
        } },
      } }, token)
      expect(added.status).toBe(200)
    }

    const sent: unknown[] = []
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id, params } = msg as { id: string; params: { input: unknown } }
      sent.push(params.input)
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, result: { turn: { id: 'new-turn' } } } })
    }
    try {
      await deviceStore.revoke(first.device.id)
      gateway!.disconnectDevice(first.device.id)
      router.emit('codex.recv', { targetId: 'local', agent: 'pi', seq: 1, msg: {
        method: 'turn/completed', params: { threadId: address.threadId, turn: { id: 'previous-turn', status: 'completed' } },
      } })
      const taken = await requestJson('/rpc', 'POST', { method: 'mobile.queue.take' }, second.token)
      expect(taken.json()).toEqual({ queues: [{ ...address, sentIds: [second.device.id] }] })
      expect(sent).toEqual([[{ type: 'text', text: second.device.name }]])
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('只接收已配对手机的定型断线报告，忽略敏感字段并限制写入频率', async () => {
    const { token } = await deviceStore.add({ name: '连接日志测试手机', ip: '127.0.0.1', now })
    const log = vi.spyOn(router, 'logMobileLinkDrop')
    const entry = { at: now, route: 'lan', elapsedMs: 1000, reason: 'heartbeat_timeout' }
    const body = { method: 'mobile.linkDrop', params: { ...entry, token, host: 'private.example.com', text: 'share content' } }
    try {
      expect((await requestJson('/rpc', 'POST', body)).status).toBe(401)
      expect((await requestJson('/rpc', 'POST', { ...body, params: { ...entry, reason: 'untrusted text' } }, token)).status).toBe(400)
      expect(log).not.toHaveBeenCalled()
      expect((await requestJson('/rpc', 'POST', body, token)).status).toBe(200)
      expect((await requestJson('/rpc', 'POST', body, token)).status).toBe(200)
      expect(log.mock.calls).toEqual([[entry]])
    } finally {
      log.mockRestore()
    }
  })

  it('一次 HTTPS 调用恢复会话并返回最近一页，沿用 Agent 给出的游标', async () => {
    const { token } = await deviceStore.add({ name: '历史测试手机', ip: '127.0.0.1', now })
    const params = { targetId: 'local', agent: 'codex', threadId: 'history-thread' }
    const calls: unknown[] = []
    const recoveryLog = vi.spyOn(router, 'logMobileRecovery')
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const request = msg as { id: string; method: string; params: unknown }
      calls.push({ targetId, agent, method: request.method, params: request.params })
      const thread = { id: params.threadId, status: { type: 'idle' }, turns: [] }
      const result = request.method === 'thread/turns/list'
        ? { data: [{ id: 'recent', items: [] }], nextCursor: 'older' }
        : { thread, ...(request.method === 'thread/resume' ? { turnsBackwardsCursor: 'newest' } : {}) }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id: request.id, result } })
    }
    try {
      const body = { method: 'mobile.history.open', params: { ...params, method: 'turn/start', cwd: '/irrelevant' } }
      expect((await requestJson('/rpc', 'POST', body)).status).toBe(401)
      const result = await requestJson('/rpc', 'POST', body, token)
      expect(result.status).toBe(200)
      expect(result.json()).toMatchObject({ resumed: true,
        thread: { id: params.threadId, turns: [{ id: 'recent' }] }, earlier: { turns: 'older' },
      })
      expect(calls).toEqual([
        { targetId: 'local', agent: 'codex', method: 'thread/resume', params: { threadId: params.threadId, excludeTurns: true, qingcodeHistoryPageSize: 8 } },
        { targetId: 'local', agent: 'codex', method: 'thread/turns/list', params: {
          threadId: params.threadId, cursor: 'newest', limit: 8, sortDirection: 'desc', itemsView: 'full',
        } },
      ])
      calls.length = 0
      const read = await requestJson('/rpc', 'POST', { method: 'mobile.history.read', params }, token)
      expect(read.status).toBe(200)
      expect(read.json()).toMatchObject({ resumed: false,
        thread: { id: params.threadId, turns: [{ id: 'recent' }] }, earlier: { turns: 'older' },
      })
      expect(calls).toEqual([
        { targetId: 'local', agent: 'codex', method: 'thread/read', params: { threadId: params.threadId, includeTurns: false, qingcodeHistoryPageSize: 8 } },
        { targetId: 'local', agent: 'codex', method: 'thread/turns/list', params: {
          threadId: params.threadId, cursor: null, limit: 8, sortDirection: 'desc', itemsView: 'full',
        } },
      ])
      expect((await requestJson('/rpc', 'POST', { method: 'mobile.history.read', params: {} }, token)).status).toBe(400)
      expect(recoveryLog.mock.calls).toEqual([
        ['mobile.history.open', expect.any(Number), undefined],
        ['mobile.history.read', expect.any(Number), undefined],
        ['mobile.history.read', expect.any(Number), 'invalid_params'],
      ])
    } finally {
      recoveryLog.mockRestore()
      handleCodexRequest = undefined
    }
  })

  it.each(['codex', 'claude', 'pi'].flatMap(agent => ['open', 'read'].map(action => ({ agent, action }))))(
    'mobile.history.$action uses a bundled $agent page without another target round trip', async ({ agent, action }) => {
      const { token } = await deviceStore.add({ name: 'History', ip: '127.0.0.1', now })
      const params = { targetId: 'local', agent, threadId: 'bundled' }
      const calls: string[] = []
      handleCodexRequest = ({ targetId, agent, msg }) => {
        const { id, method } = msg as { id: string; method: string }
        calls.push(method)
        const result = {
          thread: { id: params.threadId, status: { type: 'idle' }, turns: [] },
          qingcodeHistoryPage: { result: { data: [{ id: 'last', items: [] }, { id: 'first', items: [] }], nextCursor: 'older' } },
        }
        router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, result } })
      }
      try {
        const response = await requestJson('/rpc', 'POST', { method: `mobile.history.${action}`, params }, token)
        expect(response.json()).toMatchObject({
          resumed: action === 'open', thread: { turns: [{ id: 'first' }, { id: 'last' }] }, earlier: { turns: 'older' },
        })
        expect(calls).toEqual([action === 'open' ? 'thread/resume' : 'thread/read'])
      } finally {
        handleCodexRequest = undefined
      }
    })

  it('快速打开尚无历史的 Codex 对话后，手机可使用原对话发送', async () => {
    const { token } = await deviceStore.add({ name: '未保存对话测试手机', ip: '127.0.0.1', now })
    const thread = { id: 'fresh-thread', status: { type: 'idle' }, turns: [] }
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id, method } = msg as { id: string; method: string }
      const reply = method === 'thread/read' ? { result: { thread } } : { error: {
        code: -32600,
        message: method === 'thread/resume' ? `no rollout found for thread id ${thread.id}`
          : `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`,
      } }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, ...reply } })
    }
    try {
      const response = await requestJson('/rpc', 'POST', {
        method: 'mobile.history.open', params: { targetId: 'local', agent: 'codex', threadId: thread.id },
      }, token)
      expect(response.status).toBe(200)
      expect(response.json()).toEqual({ resumed: true, thread, earlier: null })
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('长历史只到发起设备，同名请求、桌面请求与审批互不干扰', async () => {
    const a = await deviceStore.add({ name: '本人手机', ip: '127.0.0.1', now })
    const b = await deviceStore.add({ name: '备用手机', ip: '127.0.0.1', now })
    const receivedA: GatewayEvent[] = []
    const receivedB: GatewayEvent[] = []
    const desktopEvents: unknown[] = []
    const desktop: WirePort = {
      postMessage: (message) => desktopEvents.push(message),
      on: () => undefined,
      start: () => undefined,
      close: () => undefined,
    }
    router.attachPort(desktop)
    const openPhone = (token: string, received: GatewayEvent[]) => openEventStream(token, (event) => {
      if (event.name === 'codex.recv') received.push(event)
      return event.name === 'target.state'
    })
    const first = openPhone(a.token, receivedA)
    const second = openPhone(b.token, receivedB)
    const request = async (token: string, method: 'codex.send' | 'mobile.turn.start') => {
      const params = method === 'codex.send'
        ? { targetId: 'local', msg: { id: 'c1', method: 'thread/read' } }
        : { targetId: 'local', agent: 'codex', accessMode: 'auto', msg: {
          id: 'c1', method: 'turn/start', params: { threadId: 'thread', input: [] },
        } }
      expect((await requestJson('/rpc', 'POST', { method, params }, token)).status).toBe(200)
      return (lastCodexSend as { msg: { id: string } }).msg.id
    }
    const reply = (msg: unknown) => router.emit('codex.recv', { targetId: 'local', agent: 'codex', seq: null, msg })
    const received = (msg: unknown, seq: number | null = null) => ({
      name: 'codex.recv', payload: { targetId: 'local', agent: 'codex' as const, seq, msg },
    })
    try {
      await Promise.all([first.ready, second.ready])
      const mobileIdA = await request(a.token, 'codex.send')
      const mobileIdB = await request(b.token, 'mobile.turn.start')
      expect(new Set([mobileIdA, mobileIdB, 'c1']).size).toBe(3)
      const desktopRequest = { targetId: 'local', msg: { id: 'c1', method: 'thread/read' } }
      await router.invoke('codex.send', desktopRequest)
      expect(lastCodexSend).toEqual(desktopRequest)

      const desktopReply = { id: 'c1', result: { desktop: true } }
      const error = { code: -32000, message: '模拟错误' }
      const result = { history: 'x'.repeat(2 * MAX_REQUEST_BYTES) }
      const approval = { id: 17, method: 'item/commandExecution/requestApproval', params: {} }
      reply(desktopReply)
      reply({ id: mobileIdB, error })
      reply({ id: mobileIdA, result })
      router.emit('codex.recv', received(approval, 8).payload)
      router.emit('target.state', { id: 'local', state: 'ready' })
      await Promise.all([first.event, second.event])

      expect(receivedA).toEqual([received({ id: 'c1', result }), received(approval, 8)])
      expect(receivedB).toEqual([received({ id: 'c1', error }), received(approval, 8)])
      expect(desktopEvents).toEqual([
        { t: 'evt', ...received(desktopReply) },
        { t: 'evt', ...received(approval, 8) },
        { t: 'evt', name: 'target.state', payload: { id: 'local', state: 'ready' } },
      ])

      const oldId = await request(a.token, 'codex.send')
      gateway?.disconnectDevice(a.device.id)
      const afterReconnect: GatewayEvent[] = []
      const reconnected = openPhone(a.token, afterReconnect)
      try {
        await reconnected.ready
        const newId = await request(a.token, 'codex.send')
        reply({ id: oldId, result: { stale: true } })
        reply({ id: newId, result: { fresh: true } })
        router.emit('target.state', { id: 'local', state: 'ready' })
        await reconnected.event
        expect(afterReconnect).toEqual([received({ id: 'c1', result: { fresh: true } })])
      } finally {
        reconnected.close()
      }
    } finally {
      first.close()
      second.close()
    }
  }, 20_000)

  it('Agent 分页回放只到请求设备，跨页重复的未决审批只发一次，保留游标前的审批', async () => {
    const a = await deviceStore.add({ name: '重连手机', ip: '127.0.0.1', now })
    const b = await deviceStore.add({ name: '在线手机', ip: '127.0.0.1', now })
    const seen: GatewayEvent[] = []
    const other: GatewayEvent[] = []
    const accept = (log: GatewayEvent[]) => (event: GatewayEvent) => {
      if (event.name === 'codex.recv' || event.name === 'mobile.replay.complete') log.push(event)
      return event.name === 'target.state'
    }
    const first = openEventStream(a.token, accept(seen))
    const second = openEventStream(b.token, accept(other))
    const targetId = 'directed-replay'
    const agent = 'claude'
    const delta = { method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'r', itemId: 'i', delta: 'test' } }
    const request = { id: 19, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } }
    const recent = { ...request, id: 20 }
    const backgroundTaskSnapshot = { method: 'qingcode/backgroundTasks/snapshot', params: {
      threads: [{ threadId: 't', tasks: [{ id: 'build', type: 'local_bash', description: '构建' }] }],
    } }
    const finished = { method: 'qingcode/backgroundTasks/updated', params: { threadId: 't', tasks: [] } }
    const cursors: number[] = []
    handleAgentReplay = (params) => {
      cursors.push(params.sinceSeq as number)
      if (params.sinceSeq === 2) {
        router.emit('codex.recv', { targetId, agent, seq: 5, msg: finished })
        return { instance: 'host-a', events: [{ seq: 3, msg: recent }], lastSeq: 4, truncated: false,
          next: { sinceSeq: 3, throughSeq: 4 }, accessModes: true, backgroundTaskSnapshot, pendingInteractionIds: [19, 20] }
      }
      return { instance: 'host-a', events: [{ seq: 4, msg: delta }, { seq: 1, msg: request }, { seq: 3, msg: recent }],
        lastSeq: 4, truncated: false, next: null, accessModes: true }
    }
    try {
      await Promise.all([first.ready, second.ready])
      const attached = await requestJson('/rpc', 'POST', { method: 'server.req', params: {
        targetId, method: 'codex.attach', params: { sinceSeq: 2, agent },
      } }, a.token)
      expect(attached.json()).toMatchObject({ instance: 'host-a', sinceSeq: 2, lastSeq: 4, truncated: false, isolatedReplay: true, mobileAccessModes: true })
      router.emit('target.state', { id: targetId, state: 'ready' })
      await Promise.all([first.event, second.event])
      expect(cursors).toEqual([2, 3])
      expect(seen).toMatchObject([
        { payload: { seq: 3, replay: true, msg: recent } },
        { payload: { seq: 4, replay: true } },
        { payload: { seq: 1, replay: true, msg: request } },
        { payload: { seq: null, replay: true, msg: backgroundTaskSnapshot, backgroundTaskSeq: 4 } },
        { payload: { agent, seq: 5, msg: finished } },
        { name: 'mobile.replay.complete', payload: { instance: 'host-a', sinceSeq: 2, pendingInteractionIds: [19, 20] } },
      ])
      expect(other).toMatchObject([{ payload: { agent, seq: 5, msg: finished } }])
    } finally {
      handleAgentReplay = undefined
      first.close()
      second.close()
    }
  })

  it('积压过大时只补发精简事件并标记缺口，压缩的事件流逐条送达，保活流只收心跳', async () => {
    const phone = await deviceStore.add({ name: '久未打开的手机', ip: '127.0.0.1', now })
    const log: GatewayEvent[] = []
    const keepalive: GatewayEvent[] = []
    const header = { 'X-QingCode-Event-Client': 'android-long', 'Accept-Encoding': 'gzip' }
    const page = openEventStream(phone.token, (event) => {
      if (event.name === 'codex.recv' || event.name === 'mobile.replay.complete') log.push(event)
      return event.name === 'target.state'
    }, undefined, header)
    const service = openEventStream(phone.token, (event) => {
      if (event.name !== 'ping') keepalive.push(event)
      return false
    }, undefined, { 'X-QingCode-Event-Client': 'keepalive' })
    service.event.catch(() => undefined)
    const targetId = 'long-replay'
    const params = { threadId: 't', turnId: 'r', itemId: 'i' }
    handleAgentReplay = ({ sinceSeq }) => sinceSeq === 1
      ? { events: [{ seq: 2, msg: { method: 'item/started', params } },
          { seq: 3, msg: { method: 'item/commandExecution/outputDelta', params: { ...params, delta: 'x'.repeat(600 * 1024) } } }],
        lastSeq: 5, truncated: false, next: { sinceSeq: 3, throughSeq: 5 }, accessModes: true }
      : { events: [{ seq: 4, msg: { method: 'item/completed', params } },
          { seq: 5, msg: { method: 'turn/completed', params: { threadId: 't', turn: { id: 'r' } } } }],
        lastSeq: 5, truncated: false, next: null, accessModes: true }
    try {
      await Promise.all([page.ready, service.ready])
      const attached = await requestJson('/rpc', 'POST', { method: 'server.req', params: {
        targetId, method: 'codex.attach', params: { sinceSeq: 1, agent: 'codex' },
      } }, phone.token, header)
      expect(attached.json()).toMatchObject({ lastSeq: 5, truncated: true, isolatedReplay: true })
      router.emit('codex.recv', { targetId, agent: 'codex', seq: 6, msg: { method: 'turn/diff/updated', params: { diff: 'x' } } })
      router.emit('target.state', { id: targetId, state: 'ready' })
      await page.event
      expect(log).toMatchObject([
        { payload: { seq: 5, replay: true, msg: { method: 'turn/completed' } } },
        { name: 'mobile.replay.complete', payload: { lastSeq: 5, truncated: true, accessModes: true } },
      ])
      expect(keepalive).toEqual([])
      const stats = await requestJson('/rpc', 'POST', { method: 'mobile.traffic' }, phone.token)
      expect(stats.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'events', requests: 2, up: 0, down: expect.any(Number) }),
      ]))
      expect((stats.json() as { method: string; down: number }[]).find((row) => row.method === 'events')?.down).toBeGreaterThan(0)
    } finally {
      handleAgentReplay = undefined
      page.close()
      service.close()
    }
  })

  it.each([false, true])('手机打开长对话时首页按大小缩短，超长的一轮改按条目读取，响应可压缩 (bundled=%s)', async bundled => {
    const { token } = await deviceStore.add({ name: '长对话手机', ip: '127.0.0.1', now })
    const address = { targetId: 'local', agent: 'codex', threadId: 'long-thread' }
    const row = (id: string, kilobytes: number) => ({ id, type: 'agentMessage', text: '输出'.repeat(kilobytes * 171) })
    const calls: { method: string; limit?: number }[] = []
    let turns: { id: string; items: unknown[] }[] = []
    let itemsSupported = true
    handleCodexRequest = ({ targetId, agent, msg }) => {
      const { id, method, params } = msg as { id: string; method: string; params: { limit: number; itemsView?: string } }
      if (method.endsWith('/list')) calls.push({ method, limit: params.limit })
      const page = <T>(rows: T[]) => ({ data: rows.slice(0, params.limit), nextCursor: rows.length > params.limit ? `after-${params.limit}` : null })
      const reply = method === 'thread/turns/list'
        ? { result: page(params.itemsView === 'full' ? turns : turns.map((turn) => ({ ...turn, items: [] }))) }
        : method === 'thread/items/list'
          ? itemsSupported ? { result: page([...turns[0]!.items].reverse().map((item) => ({ item }))) }
            : { error: { code: -32601, message: 'Method not found' } }
          : { result: { thread: { id: address.threadId, status: { type: 'idle' }, turns: [] },
              ...(bundled && { qingcodeHistoryPage: { result: { data: turns.slice(0, 8), nextCursor: null } } }) } }
      router.emit('codex.recv', { targetId, agent, seq: null, msg: { id, ...reply } })
    }
    let compressedBytes = 0
    const request = { method: 'mobile.history.read', params: address }
    const read = async () => {
      calls.length = 0
      const response = await requestJson('/rpc', 'POST', request, token, { 'Accept-Encoding': 'gzip' })
      expect(response.status).toBe(200)
      expect(response.headers['content-encoding']).toBe('gzip')
      const text = gunzipSync(response.bytes).toString('utf8')
      compressedBytes = response.bytes.length
      expect(response.bytes.length).toBeLessThan(text.length / 5)
      return JSON.parse(text) as { thread: { turns: { id: string; items: { id: string }[] }[] }; earlier: unknown }
    }
    try {
      turns = Array.from({ length: 10 }, (_, index) => ({ id: `turn-${10 - index}`, items: [row(`item-${10 - index}`, 200)] }))
      const recent = await read()
      const stats = { method: 'mobile.traffic' }
      expect((await requestJson('/rpc', 'POST', stats, token)).json()).toEqual([{
        route: 'lan', method: request.method, requests: 1, up: Buffer.byteLength(JSON.stringify(request)), down: compressedBytes,
      }])
      const other = await deviceStore.add({ name: '另一台手机', ip: '127.0.0.1', now })
      expect((await requestJson('/rpc', 'POST', stats, other.token)).json()).toEqual([])
      expect(recent.thread.turns.map(({ id }) => id)).toEqual(['turn-9', 'turn-10'])
      expect(recent.earlier).toEqual({ turns: 'after-2' })
      expect(calls.map(({ limit }) => limit)).toEqual(bundled ? [2] : [8, 2])

      turns = [{ id: 'huge', items: Array.from({ length: 40 }, (_, index) => row(`i${index}`, 50)) }]
      const tail = await read()
      expect(tail.thread.turns[0]?.items.map(({ id }) => id)).toEqual(Array.from({ length: 10 }, (_, index) => `i${30 + index}`))
      expect(tail.earlier).toMatchObject({ turn: { id: 'huge' }, items: 'after-10', nextTurn: null })

      // 旧版 Agent 没有条目分页时仍返回完整的一轮。
      itemsSupported = false
      const whole = await read()
      expect(whole.thread.turns[0]?.items).toHaveLength(40)
    } finally {
      handleCodexRequest = undefined
    }
  })

  it('Android 页面流带连接编号时，回放不会写进同设备后开的后台保活流', async () => {
    const phone = await deviceStore.add({ name: '保活手机', ip: '127.0.0.1', now })
    const pageLog: GatewayEvent[] = []
    const serviceLog: GatewayEvent[] = []
    const accept = (log: GatewayEvent[]) => (event: GatewayEvent) => {
      if (event.name === 'codex.recv' || event.name === 'mobile.replay.complete') log.push(event)
      return event.name === 'target.state'
    }
    const header = { 'X-QingCode-Event-Client': 'android-page' }
    const page = openEventStream(phone.token, accept(pageLog), undefined, header)
    await page.ready
    // 后台保活服务用同一令牌、不带编号，且比页面流更晚建立。
    const service = openEventStream(phone.token, accept(serviceLog))
    const targetId = 'keepalive-replay'
    const delta = { method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'r', itemId: 'i', delta: 'x' } }
    handleAgentReplay = () => ({ events: [{ seq: 2, msg: delta }], lastSeq: 2, truncated: false, next: null, accessModes: false })
    try {
      await service.ready
      const attached = await requestJson('/rpc', 'POST', { method: 'server.req', params: {
        targetId, method: 'codex.attach', params: { sinceSeq: 1, agent: 'codex' },
      } }, phone.token, header)
      expect(attached.json()).toMatchObject({ lastSeq: 2, isolatedReplay: true })
      router.emit('target.state', { id: targetId, state: 'ready' })
      await Promise.all([page.event, service.event])
      expect(pageLog).toMatchObject([
        { payload: { seq: 2, replay: true } },
        { name: 'mobile.replay.complete', payload: { lastSeq: 2 } },
      ])
      expect(serviceLog).toEqual([])
    } finally {
      handleAgentReplay = undefined
      page.close()
      service.close()
    }
  })

  it('手机只收到自己接回的终端事件，其他设备不能接回同一终端', async () => {
    const owner = await deviceStore.add({ name: '本人手机', ip: '127.0.0.1', now })
    const watcher = await deviceStore.add({ name: '另一台手机', ip: '127.0.0.1', now })
    const project = { projectId: 'test-project', targetId: 'local' }
    const call = (method: string, params: unknown, token: string) => requestJson('/rpc', 'POST', { method, params }, token)
    expect((await call('mobile.term.open', project, owner.token)).status).toBe(403)
    gateway?.setTerminalEnabled(true)
    const interested = (event: GatewayEvent) => event.name === 'mobile.terminal' || event.name === 'target.state'
    const first = openEventStream(owner.token, interested)
    const second = openEventStream(watcher.token, interested)
    try {
      await Promise.all([first.ready, second.ready])
      const opened = await call('mobile.term.open', project, owner.token)
      expect(opened.status).toBe(200)
      const { termId } = opened.json() as { termId: string }
      expect((await call('mobile.term.attach', { ...project, termId }, watcher.token)).status).toBe(403)
      expect((await call('mobile.term.attach', { ...project, termId }, owner.token)).status).toBe(200)
      const data = { targetId: 'local', name: 'term.data', payload: { termId, seq: 1, data: 'YQ==' } }
      router.emit('server.evt', data)
      router.emit('target.state', { id: 'local', state: 'ready' })
      expect(await first.event).toEqual({ name: 'mobile.terminal', payload: { ...data, projectId: project.projectId } })
      expect((await second.event).name).toBe('target.state')
    } finally {
      first.close()
      second.close()
      gateway?.setTerminalEnabled(false)
    }
  }, 20_000)

  it('已配对的 App 经 /rpc 加入账户，设备身份只按令牌认定', async () => {
    const { token, device } = await deviceStore.add({ name: '手机', ip: '127.0.0.1' })
    const enroll = (params: unknown, bearer = token) =>
      requestJson('/rpc', 'POST', { method: 'mobile.account.enroll', params }, bearer)
    const joined = { accountPublicKey: 'key', memberId: 'member', statements: [] }
    accountEnroll.mockReset().mockResolvedValue(joined)

    const reply = await enroll({ name: 'Pixel', publicKey: 'pk', deviceId: '别人的设备' })
    expect(reply.status).toBe(200)
    expect(reply.json()).toEqual(joined)
    expect(accountEnroll).toHaveBeenLastCalledWith({ deviceId: device.id, name: 'Pixel', publicKey: 'pk' })
    expect((await enroll({ name: 'Pixel', publicKey: 'pk', accountId: 'acc' })).status).toBe(200)
    expect(accountEnroll).toHaveBeenLastCalledWith({ deviceId: device.id, name: 'Pixel', publicKey: 'pk', accountId: 'acc' })

    accountEnroll.mockClear()
    for (const params of [
      undefined, {}, { name: 'Pixel' }, { publicKey: 'pk' }, { name: 1, publicKey: 'pk' },
      { name: 'Pixel', publicKey: 'p'.repeat(1025) }, { name: 'Pixel', publicKey: 'pk', accountId: 1 },
    ]) {
      const invalid = await enroll(params)
      expect(invalid.status).toBe(400)
      expect(invalid.json()).toMatchObject({ error: { code: 'invalid_params' } })
    }
    expect(accountEnroll).not.toHaveBeenCalled()

    // 账户层拒绝时不能回 401，否则手机会当成配对失效。
    accountEnroll.mockRejectedValueOnce(new RouterError('forbidden', '这台手机已被移出账户'))
    expect((await enroll({ name: 'Pixel', publicKey: 'pk' })).status).toBe(403)

    accountEnroll.mockClear()
    await deviceStore.revoke(device.id)
    gateway?.disconnectDevice(device.id)
    expect((await enroll({ name: 'Pixel', publicKey: 'pk' })).status).toBe(401)
    expect(accountEnroll).not.toHaveBeenCalled()
  })

  it('浏览器入口和未提供账户功能的网关都不能加入账户', async () => {
    const body = { method: 'mobile.account.enroll', params: { name: '浏览器', publicKey: 'pk' } }
    const origin = 'https://qingcode.example.test'
    const host = { Host: 'qingcode.example.test', Origin: origin }
    accountEnroll.mockReset()
    gateway?.setWebOrigin(origin)
    try {
      const paired = await requestJson('/web/session', 'POST', { code: PAIR_CODE, deviceName: '浏览器' }, undefined, host)
      expect(paired.status).toBe(200)
      const web = { ...host, Cookie: paired.headers['set-cookie']![0]!.split(';')[0]!,
        'X-QingCode-Device': (paired.json() as { id: string }).id }
      const reply = await requestJson('/web/rpc', 'POST', body, undefined, web)
      expect(reply.json()).toMatchObject({ ok: false, error: { code: 'unknown_method' } })
    } finally {
      gateway?.setWebOrigin('')
    }

    const bare = new MobileGateway({
      router, devices: deviceStore, getPairingCode: async () => PAIR_CODE, desktopName: '节点',
      version: '0.0.1', bindHost: '127.0.0.1',
    })
    await bare.start(0, certificate!)
    try {
      const { token } = await deviceStore.add({ name: '手机', ip: '127.0.0.1' })
      const reply = await requestJson('/rpc', 'POST', body, token, {}, undefined, bare.boundPort!)
      expect(reply.json()).toMatchObject({ ok: false, error: { code: 'unknown_method' } })
    } finally {
      await bare.stop()
    }
    expect(accountEnroll).not.toHaveBeenCalled()
  })

  it('账户可用时通知已连接的手机', async () => {
    const { token } = await deviceStore.add({ name: '手机', ip: '127.0.0.1' })
    const stream = openEventStream(token, (event) => event.name === 'account.ready')
    try {
      await stream.ready
      router.emit('account.ready', {})
      await expect(stream.event).resolves.toEqual({ name: 'account.ready', payload: {} })
    } finally {
      stream.close()
    }
  })

  it('requires a Hub grant for web sessions and leaves the native phone code intact', async () => {
    const current = gateway!
    const hubPort = await current.openHubListener(certificate!, {
      id: 'hub', name: 'Test', port: 16003, host: '127.0.0.1', fingerprint: certificate!.fingerprint,
      online: true, lastSeenAt: now, bytes: 0,
    })
    const headers = { Host: '127.0.0.1:16003', Origin: 'http://127.0.0.1:16003' }
    const login = (code: string) => requestJson('/web/session', 'POST', { code }, undefined, headers, hubPort)
    try {
      expect((await requestJson('/pair', 'POST', { code: '123456' })).status).toBe(401)
      expect((await login(PAIR_CODE)).status).toBe(401)
      const code = current.issueHubCode()
      expect((await login(code)).status).toBe(401)
      expect((await requestJson('/pair', 'POST', { code }, undefined, {}, undefined, hubPort)).status).toBe(200)
    } finally {
      await current.closeHubListener()
    }
  })

  it('Hub 独立监听只接受原生 TLS，临时码轮换、超时和并发消费不影响局域网', async () => {
    const current = gateway!
    const hubPort = await current.openHubListener(certificate!)
    const hub = (path: string, body?: unknown, token?: string) =>
      requestJson(path, body === undefined ? 'GET' : 'POST', body, token, {}, undefined, hubPort)
    const pair = (code: string) => hub('/pair', { code, deviceName: 'Hub' })
    try {
      expect(await current.openHubListener(certificate!)).toBe(hubPort)
      expect(hubPort).not.toBe(port)
      expect((await hub('/probe')).json()).toMatchObject({ fingerprint: certificate!.fingerprint })
      current.setWebOrigin('https://qingcode.example.test')
      current.configureWebHttp(true)
      expect((await requestJson('/web/probe', 'GET', undefined, undefined,
        { Host: 'qingcode.example.test' }, undefined, hubPort)).status).toBe(404)
      await expect(requestJson('/web/', 'GET', undefined, undefined, {}, hubPort)).rejects.toThrow()
      expect((await pair(PAIR_CODE)).status).toBe(401)
      const expired = current.issueHubCode()
      now += 300_000
      expect((await pair(expired)).status).toBe(401)
      const replaced = current.issueHubCode()
      const code = current.issueHubCode()
      expect(code).toMatch(/^[a-zA-Z0-9_-]{20}$/)
      expect((await pair(replaced)).status).toBe(401)
      expect((await requestJson('/pair', 'POST', { code })).status).toBe(401)
      for (let i = 0; i < 9; i++) await pair('invalid')
      expect((await pair('invalid')).status).toBe(429)
      const results = await Promise.all([pair(code), pair(code)])
      expect(results.map((item) => item.status).sort()).toEqual([200, 401])
      const { token } = results.find((item) => item.status === 200)!.json() as { token: string }
      const list = { method: 'targets.list', params: {} }
      expect((await hub('/rpc', list, token)).status).toBe(200)
      expect((await deviceStore.list()).find((item) => item.name === 'Hub')?.lastIp).toBe('hub')
      expect((await requestJson('/rpc', 'POST', list, token)).status).toBe(200)
      await current.stop()
      expect((await hub('/rpc', list, token)).status).toBe(200)
      const old = current.issueHubCode()
      await current.closeHubListener()
      expect(() => current.issueHubCode()).toThrow()
      const newPort = await current.openHubListener(certificate!)
      expect((await requestJson('/pair', 'POST', { code: old }, undefined, {}, undefined, newPort)).status).toBe(401)
    } finally {
      await current.closeHubListener()
      current.setWebOrigin('')
      current.configureWebHttp(false)
      await current.start(port, certificate!)
    }
    expect((await requestJson('/probe', 'GET')).status).toBe(200)
  })
})
