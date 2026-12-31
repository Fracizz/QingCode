// 浏览器开发模式：无 window.QnNative 时用内存假数据把全部页面点通（多 Agent、只读文件/差异；不触网、不打印凭据）。
import {
  encodeAccountInvite, AGENT_CAPABILITIES, agentLabel, isMarkdownPath, isMobileRpcMethod, isMobileServerMethod, isMobileTerminalMethod,
  QUOTA_ACTIVITY_EVENT, legacyGlobalAccessMode, resolveAccessMode, turnAccessOverride, type AccessDefaults, type MobileTerminalMethod,
} from '@qn/codex-client'
import type { TermInfo, TermOutputChunk, ThreadUnreadEntry } from '@qn/protocol'
import { buildConnectionInfo, normalizeFingerprint } from './link'
import type { NativeCallbacks, NativePort } from './native'
import type { AgentKind, Connection, GatewayEvent, Project, Target } from './types'

export const MOCK_FP = '0123456789abcdef'.repeat(4)
export const MOCK_CODE = 'mock1234'
export const MOCK_HOST = '192.168.10.87'
export const MOCK_PORT = 38500
export const MOCK_DEVICE = '模拟电脑'
export const MOCK_TOKEN = 'mock-token'

export const MOCK_SAMPLE_TEXT = buildConnectionInfo({
  host: MOCK_HOST,
  port: MOCK_PORT,
  fp: MOCK_FP,
  name: MOCK_DEVICE,
  code: MOCK_CODE,
}).text

/** 账户预览：在连接页粘贴此链接加入，得到两台在线机器和一台离线机器。 */
const MOCK_ACCOUNT_ID = 'a'.repeat(32)
type MockNode = {
  id: string; name: string; host: string; fp: string; platform: string
  offline?: boolean; rttMs?: number; replying?: boolean
}
const MOCK_NODES: MockNode[] = [
  { id: '1'.repeat(32), name: '工作电脑', host: 'mock-work.invalid', fp: '1'.repeat(64), platform: 'win32' },
  { id: '2'.repeat(32), name: '验收机 93', host: 'mock-93.invalid', fp: '2'.repeat(64), platform: 'linux' },
  { id: '3'.repeat(32), name: '家里的 Mac', host: 'mock-mac.invalid', fp: '3'.repeat(64), platform: 'darwin', offline: true },
]
// 保持两台机器同时回复，便于反复检查切换、折叠和窄屏换行。
const PREVIEW_LAN_HOST = '192.168.1.15'
const PREVIEW_NODES: MockNode[] = [
  { id: '1'.repeat(32), name: 'Dev-PC', host: 'com-xf.qnhub.invalid', fp: MOCK_FP, platform: 'win32', rttMs: 57 },
  { id: '2'.repeat(32), name: 'WinDev', host: 'windev.qnhub.invalid', fp: '2'.repeat(64), platform: 'win32', rttMs: 47, replying: true },
  { id: '3'.repeat(32), name: 'Ubuntu', host: 'ubuntu.qnhub.invalid', fp: '3'.repeat(64), platform: 'linux', rttMs: 55, replying: true },
  { id: '4'.repeat(32), name: 'MINI-PC', host: 'mini-pc.qnhub.invalid', fp: '4'.repeat(64), platform: 'linux', rttMs: 362 },
  { id: '5'.repeat(32), name: 'MacBook', host: 'macbook.qnhub.invalid', fp: '5'.repeat(64), platform: 'darwin', offline: true },
]
export const MOCK_ACCOUNT_LINK = encodeAccountInvite({ host: MOCK_NODES[0]!.host, port: 47391, fp: MOCK_NODES[0]!.fp, name: MOCK_NODES[0]!.name, code: 'mock-join' })

const STORAGE_PREFIX = 'qn-mobile-mock:'
const SECOND = 1000

type JsonRecord = Record<string, unknown>
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback

class MockError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'MockError'
  }
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

const MOCK_TARGETS: Target[] = [
  { id: 'local', kind: 'local', name: '本机' },
  {
    id: 'ssh-93',
    kind: 'ssh',
    name: '验收机 93',
    host: '192.168.10.93',
    port: 22,
    username: 'root',
    auth: { kind: 'password' },
  },
]

const LONG_PROJECT_PATH = String.raw`D:\workspace\clients\hospital-group\enterprise-medical-information-system-frontend-monorepo-v2`

const MOCK_PROJECTS: Project[] = [
  {
    id: 'p-local',
    targetId: 'local',
    name: 'qingcode-next',
    path: 'D:\\code\\qingcode-next',
    lastOpenedAt: Date.now(),
  },
  { id: 'p-93', targetId: 'ssh-93', name: 'srv', path: '/root/srv', lastOpenedAt: Date.now() - 86_400_000 },
  // 超长名称与路径：用来检查列表、标题栏在窄屏上的截断。
  {
    id: 'p-long',
    targetId: 'local',
    name: 'enterprise-medical-information-system-frontend-monorepo-v2',
    path: LONG_PROJECT_PATH,
    lastOpenedAt: Date.now() - 3_600_000,
  },
]

type Stream = { id: string; heartbeat: ReturnType<typeof setInterval> | null }
type MockTerminal = { project: Project; info: TermInfo; chunks: TermOutputChunk[]; attached: boolean }
type MockTurn = { id: string; status: 'inProgress' | 'completed' | 'interrupted'; items: JsonRecord[] }

/** 本机启用 Codex / Claude / pi（pi 模拟未安装），93 上关闭 Claude。 */
export const MOCK_AGENT_SETTINGS = {
  defaultAgent: 'codex',
  projectTrustOnAdd: true,
  projectTrustOnEdit: true,
  agents: {
    local: { codex: { enabled: true }, claude: { enabled: true }, pi: { enabled: true } },
    'ssh-93': { claude: { enabled: false }, pi: { enabled: false } },
  },
}

const effort = (reasoningEffort: string, description = '') => ({ reasoningEffort, description })

const MOCK_MODELS: Record<AgentKind, JsonRecord[]> = {
  codex: [
    {
      id: 'gpt-5.5-codex',
      model: 'gpt-5.5-codex',
      displayName: 'GPT-5.5 Codex',
      description: 'Our most capable model for complex coding and professional work.',
      isDefault: true,
      hidden: false,
      supportedReasoningEfforts: [effort('low'), effort('medium'), effort('high'), effort('xhigh')],
      defaultReasoningEffort: 'medium',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }],
    },
    {
      id: 'gpt-5.5-mini',
      model: 'gpt-5.5-mini',
      displayName: 'GPT-5.5 Mini',
      description: 'Fast, go-to model for coding and everyday work.',
      isDefault: false,
      hidden: false,
      supportedReasoningEfforts: [effort('minimal'), effort('low'), effort('medium')],
      defaultReasoningEffort: 'low',
      serviceTiers: [],
    },
  ],
  claude: [
    {
      id: 'claude-default',
      model: 'default',
      displayName: '默认（跟随 Claude 设置）',
      description: '',
      isDefault: true,
      hidden: false,
      supportedReasoningEfforts: [effort('low'), effort('medium'), effort('high'), effort('max')],
      defaultReasoningEffort: 'high',
      serviceTiers: [],
    },
    {
      id: 'claude-fast',
      model: 'haiku',
      displayName: 'Haiku',
      description: 'Lightweight and cheap.',
      isDefault: false,
      hidden: false,
      supportedReasoningEfforts: [],
      defaultReasoningEffort: '',
      serviceTiers: [],
    },
  ],
  pi: [],
}

const agentOf = (value: unknown): AgentKind => (value === 'claude' || value === 'pi' ? value : 'codex')

/** 1×1 透明 PNG。 */
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
/** 每次最多返回 8 KiB，便于在浏览器里看到"已截断 / 加载更多"。 */
const MOCK_READ_CAP = 8 * 1024
// 模拟文件内容固定，连续分块读取应返回同一版本。
const MOCK_PROJECT_FILE_MTIME = Date.now()

function mockText(path: string): string {
  const lines = [`// mock file: ${path}`]
  if (isMarkdownPath(path)) lines.push('', `# ${basename(path)}`, '')
  for (let index = 2; index <= 800; index += 1) lines.push(`line ${index}: const value${index} = ${index * 7}`)
  return `${lines.join('\n')}\n`
}

function mockRead(path: string, params: JsonRecord): JsonRecord {
  if (!path) throw new MockError('params', '缺少 path')
  if (/missing/i.test(path)) throw new MockError('not_found', '文件不存在')
  const mtimeMs = MOCK_PROJECT_FILE_MTIME
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) {
    return { path, content: TINY_PNG, encoding: 'base64', size: 68, mtimeMs, offset: 0, length: 68, truncated: false, binary: true }
  }
  if (/\.(bin|exe|zip)$/i.test(path)) {
    return { path, content: '', encoding: 'utf8', size: 4096, mtimeMs, offset: 0, length: 0, truncated: false, binary: true }
  }
  const text = mockText(path)
  const offset = typeof params.offset === 'number' && params.offset > 0 ? Math.floor(params.offset) : 0
  const requested = typeof params.length === 'number' && params.length > 0 ? Math.floor(params.length) : 2 * 1024 * 1024
  const length = Math.max(0, Math.min(requested, MOCK_READ_CAP, text.length - offset))
  return {
    path,
    content: text.slice(offset, offset + length),
    encoding: 'utf8',
    size: text.length,
    mtimeMs,
    offset,
    length,
    truncated: offset + length < text.length,
    binary: false,
  }
}

function mockDiff(path: string): string {
  const name = path.replace(/\\/g, '/')
  return [
    `diff --git a/${name} b/${name}`,
    'index 1111111..2222222 100644',
    `--- a/${name}`,
    `+++ b/${name}`,
    '@@ -10,6 +10,7 @@ export function demo() {',
    '   const a = 1',
    '-  const b = 2',
    '+  const b = 3',
    '+  const c = a + b',
    '   return a',
    ' }',
    '',
  ].join('\n')
}

const MOCK_PROJECT_PATHS = [
  'README.md', '.gitignore', 'docs', 'docs/mvp.md',
  'apps', 'apps/mobile', 'apps/mobile/web', 'apps/mobile/web/src', 'apps/mobile/web/src/store.ts',
]
const mockBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))

function mockProjectFiles(method: string, params: JsonRecord): JsonRecord {
  const path = str(params.path)
  const paths = MOCK_PROJECT_PATHS.filter((entry) =>
    method === 'mobile.files.read' || params.hidden === true || !entry.startsWith('.'),
  )
  const entries = paths.map((entry) => {
    const directory = MOCK_PROJECT_PATHS.some((candidate) => candidate.startsWith(`${entry}/`))
    return {
      path: entry, name: basename(entry), kind: directory ? 'dir' : 'file',
      mtimeMs: MOCK_PROJECT_FILE_MTIME,
      size: directory ? 0 : new TextEncoder().encode(mockText(entry)).length,
    }
  })
  const directory = path ? `${path}/` : ''
  if (method === 'mobile.files.read') {
    const file = entries.find((entry) => entry.path === path && entry.kind === 'file')
    if (!file) throw new MockError('not_found', '文件不存在')
    const data = new TextEncoder().encode(mockText(path))
    const offset = Number.isSafeInteger(params.offset) ? Math.max(0, Number(params.offset)) : 0
    const length = Number.isSafeInteger(params.length) ? Math.max(0, Number(params.length)) : 262_144
    const part = data.slice(offset, offset + Math.min(length, 262_144))
    const version = `${MOCK_PROJECT_FILE_MTIME}:${data.length}`
    if (params.version !== undefined && params.version !== version) throw new MockError('conflict', '文件已修改')
    const content = mockBase64(part)
    return { content, length: part.length, size: data.length, version }
  }
  if (method === 'mobile.files.list') {
    if (path && !entries.some((entry) => entry.path === path && entry.kind === 'dir')) {
      throw new MockError('not_found', '目录不存在')
    }
    return {
      entries: entries.filter((entry) => entry.path.startsWith(directory) && !entry.path.slice(directory.length).includes('/')),
      truncated: false,
    }
  }
  const query = str(params.query).toLocaleLowerCase()
  const limit = typeof params.limit === 'number' ? Math.max(0, Math.min(params.limit, 200)) : 200
  const matches = entries.filter((entry) =>
    entry.path.startsWith(directory) && entry.path.toLocaleLowerCase().includes(query) && entry.kind === 'file',
  )
  return { entries: matches.slice(0, limit), truncated: matches.length > limit }
}

/** 浏览器预览里"选图"直接给一张横版示例图，便于检查附件缩略图与大图预览。 */
function mockPickedImage(): { name: string; mime: string; dataUrl: string } {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 400
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const gradient = ctx.createLinearGradient(0, 0, 640, 400)
    gradient.addColorStop(0, '#1f6f63')
    gradient.addColorStop(1, '#2c2c2c')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 640, 400)
    ctx.fillStyle = '#e6e6e6'
    ctx.font = '40px sans-serif'
    ctx.fillText('示例图片', 40, 80)
  }
  return { name: '示例图片.png', mime: 'image/png', dataUrl: canvas.toDataURL('image/png') }
}

export class MockNativePort implements NativePort {
  private readonly streams = new Map<string, Stream>()
  private readonly memory = new Map<string, string>()
  private readonly hiddenProjects = new Set<string>()
  private readonly projects: Project[] = [...MOCK_PROJECTS]
  private readonly terminals = new Map<string, MockTerminal>()
  private readonly turns = new Map<string, MockTurn[]>()
  private readonly revertedHistory = new Set<string>()
  private readonly lastQuotaActivity = new Map<string, number>()
  private readonly claudeRateLimits = new Map<string, JsonRecord>()
  private readonly resetCredits = ['reset-credit-1', 'reset-credit-2']
  private readonly threads = new Map<AgentKind, JsonRecord[]>([
    [
      'codex',
      [
        {
          id: 't-demo',
          preview: '帮我看看这个项目',
          name: '示例对话',
          cwd: 'D:\\code\\qingcode-next',
          path: 'C:\\Users\\demo\\.codex\\sessions\\rollout-t-demo.jsonl',
          updatedAt: Math.floor(Date.now() / SECOND),
        },
        {
          id: 't-long',
          preview: '请把门诊挂号、收费、药房发药三个模块的接口统一改成新的鉴权中间件，并补齐所有单元测试和集成测试用例',
          name: '',
          cwd: LONG_PROJECT_PATH,
          updatedAt: Math.floor(Date.now() / SECOND) - 7200,
        },
      ],
    ],
    [
      'claude',
      [
        {
          id: 'c-demo',
          preview: '用 Claude 审查一下改动',
          name: 'Claude 示例对话',
          cwd: 'D:\\code\\qingcode-next',
          path: 'C:\\Users\\demo\\.claude\\projects\\D--code-qingcode-next\\claude-session.jsonl',
          updatedAt: Math.floor(Date.now() / SECOND) - 60,
        },
      ],
    ],
  ])
  private seq = 0
  private counter = 0
  private nextStream = 1

  private accessDefaults?: AccessDefaults
  private readonly unread = new Map<string, Map<string, ThreadUnreadEntry>>()

  private readonly nodes: MockNode[]

  constructor(private readonly hub: NativeCallbacks, private readonly preview?: 'devices' | 'idle') {
    this.nodes = preview ? PREVIEW_NODES : MOCK_NODES
    if (!preview) return
    // 独立的模拟存储。刷新时恢复样例名单，保留切换选择、草稿等操作数据。
    const computer = this.nodes[0]!
    const paired: Connection = {
      id: 'preview-pc', name: computer.name, desktopName: computer.name, linkedNode: computer.id,
      host: PREVIEW_LAN_HOST, port: MOCK_PORT, fp: computer.fp, token: MOCK_TOKEN, createdAt: 0,
    }
    const nodes: Connection[] = this.nodes.map((node, index) => ({
      id: 'node-' + node.id, name: node.name, desktopName: node.name, accountNode: node.id,
      host: node.host, port: 443, fp: node.fp, token: '', createdAt: index + 1,
    }))
    this.writeStorage('account', JSON.stringify({ accountId: MOCK_ACCOUNT_ID, ...this.enrollment(), tokens: {}, lan: {} }))
    this.writeStorage('connections', JSON.stringify([paired, ...nodes]))
    const active = this.readStorage('active')
    if (active !== paired.id && !nodes.some((node) => node.id === active)) this.writeStorage('active', preview === 'idle' ? paired.id : nodes[2]!.id)
    this.threads.get('codex')!.push({
      id: 't-srv', name: '检查部署脚本', preview: '帮我检查服务启动顺序', cwd: '/root/srv', updatedAt: Math.floor(Date.now() / SECOND) - 600,
    })
  }

  private node(host: unknown) {
    return this.nodes.find((item) => item.host === host)
  }

  setGlobalAccessMode(defaults: AccessDefaults): void {
    this.accessDefaults = defaults
    this.emit({ name: 'settings.access', payload: this.mobileAccessSettings() })
  }

  private mobileAccessSettings() {
    const defaults = this.accessDefaults
    return {
      globalAccessMode: legacyGlobalAccessMode(defaults),
      globalAccessModes: typeof defaults === 'object' ? defaults : undefined,
    }
  }

  request(json: string): string {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(json) as unknown
    } catch {
      parsed = null
    }
    const request = isRecord(parsed) ? parsed : {}
    const id = typeof request.id === 'number' ? request.id : 0
    const method = str(request.method)
    const params = isRecord(request.params) ? request.params : {}
    // 与原生桥一致：先回 ack，再异步投递结果。
    setTimeout(() => this.dispatch(id, method, params), 10)
    return JSON.stringify({ id, queued: true })
  }

  private dispatch(id: number, method: string, params: JsonRecord): void {
    try {
      this.reply(id, this.handle(method, params))
    } catch (err) {
      const code = err instanceof MockError ? err.code : 'internal'
      const message = err instanceof Error ? err.message : '模拟网关请求失败'
      this.replyError(id, code, message)
    }
  }

  private handle(method: string, params: JsonRecord): unknown {
    switch (method) {
      case 'account.identity':
        return { publicKey: 'bW9jaw', deviceName: '模拟手机' }
      case 'account.sign':
        return { signature: 'c2ln' }
      case 'account.verify':
      case 'account.reset':
        return { ok: true }
      case 'account.request':
        return this.handleAccount(params)
      case 'probe': {
        const node = this.preview && params.host === PREVIEW_LAN_HOST ? this.nodes[0] : this.node(params.host)
        if (node?.offline) throw new MockError('network', '连接超时')
        if (node) return { fingerprint: node.fp, name: node.name, version: '0.0.1', protocol: 1, rttMs: node.rttMs ?? 32 }
        return { fingerprint: MOCK_FP, name: MOCK_DEVICE, version: '0.0.1', protocol: 1 }
      }
      case 'pair': {
        const code = str(params.code)
        const fp = normalizeFingerprint(params.fp)
        if (fp !== MOCK_FP) {
          throw new MockError('fingerprint', '地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息')
        }
        if (code !== MOCK_CODE) throw new MockError('unauthorized', '配对密码错误（模拟密码：mock1234）')
        return { token: MOCK_TOKEN, desktopName: MOCK_DEVICE }
      }
      case 'rpc':
        return this.handleRpc(params)
      case 'events.open': {
        if (this.node(params.host)?.offline) throw new MockError('network', '连接超时')
        const id = `s${this.nextStream++}`
        const stream: Stream = { id, heartbeat: null }
        this.streams.set(id, stream)
        stream.heartbeat = setInterval(() => this.emit({ name: 'ping' }), 20_000)
        this.emit({ name: 'ping', payload: { mock: true } })
        return id
      }
      case 'events.resume':
        return this.streams.has(str(params.stream))
      case 'events.close': {
        const id = str(params.stream)
        this.closeStream(id, null)
        return { closed: true }
      }
      case 'clipboard.read':
        return MOCK_SAMPLE_TEXT
      case 'images.pick':
        return { images: [mockPickedImage()], skipped: 0, overLimit: 0, heifUnsupported: 0 }
      case 'storage.get':
        return this.readStorage(str(params.key))
      case 'storage.set': {
        const key = str(params.key)
        const value = params.value
        this.writeStorage(key, value === null || value === undefined ? null : String(value))
        return { ok: true }
      }
      default:
        throw new MockError('unsupported', '不支持的原生方法')
    }
  }

  private enrollment() {
    const statement = (member: JsonRecord) => ({ payload: JSON.stringify({ v: 1, account: MOCK_ACCOUNT_ID, type: 'member', member }), sig: 'c2ln' })
    const phone = { id: 'f'.repeat(32), kind: 'phone', name: '模拟手机', seq: 1, addedAt: 1, publicKey: 'bW9jaw' }
    const statements = [phone, ...this.nodes.map((node, index) => ({
      id: node.id, kind: 'node', name: node.name, seq: 1, addedAt: index + 1, fingerprint: node.fp, platform: node.platform, routes: [{ host: node.host, port: 443 }],
    }))].map(statement)
    return { accountPublicKey: 'cHVi', memberId: phone.id, statements }
  }

  private handleAccount(request: JsonRecord): unknown {
    if (this.node(request.host)?.offline) throw new MockError('network', '连接超时')
    const enrolled = this.enrollment()
    const { statements } = enrolled
    switch (str(request.path)) {
      case '/account/enroll': return enrolled
      case '/account/challenge': return { nonce: 'mock-nonce' }
      case '/account/login': return { token: MOCK_TOKEN, statements, lan: [] }
      default: return { statements, lan: [] }
    }
  }

  private handleRpc(request: JsonRecord): unknown {
    const node = this.node(request.host)
    if (node?.offline) throw new MockError('network', '连接超时')
    if (node && request.method === 'targets.list') return [{ id: 'local', kind: 'local', name: node.name }]
    if (node && request.method === 'projects.list') {
      return this.projects.filter((project) => project.targetId === (node.platform === 'linux' ? 'ssh-93' : 'local'))
        .map((project) => ({ ...project, targetId: 'local' }))
    }
    const method = str(request.method)
    const params = isRecord(request.params) ? request.params : {}
    if (!isMobileRpcMethod(method)) throw new MockError('forbidden', '该方法不在手机网关白名单内')
    if (isMobileTerminalMethod(method)) return this.mockTerminal(method, params)
    switch (method) {
      case 'targets.list':
        return MOCK_TARGETS
      case 'target.connect':
        this.scheduleTargetStates(str(params.id))
        return null
      case 'target.disconnect':
        this.emit({ name: 'target.state', payload: { id: str(params.id), state: 'idle' } })
        return null
      case 'mobile.agents':
        return { ...MOCK_AGENT_SETTINGS, ...this.mobileAccessSettings() }
      case 'mobile.account.enroll':
        if (this.preview && request.host === PREVIEW_LAN_HOST) return { ...this.enrollment(), localNodeId: this.nodes[0]!.id }
        throw new MockError('not_found', '这台电脑还没有加入账户')
      case 'mobile.agentAuth':
      case 'usageReports.list':
        return {}
      case 'plugins.installCcusage':
        return { platform: 'linux-x64', source: 'managed' }
      case 'plugins.cancelInstall':
        return { cancelled: false }
      case 'mobile.image.preview':
        throw new MockError('not_found', '文件不存在')
      case 'mobile.files.searchCancel':
        return {}
      case 'mobile.files.list':
      case 'mobile.files.search':
      case 'mobile.files.read': {
        const project = this.projects.find((item) => item.id === params.projectId && item.targetId === params.targetId)
        if (!project) throw new MockError('not_found', '项目不存在')
        return mockProjectFiles(method, params)
      }
      case 'projects.list': {
        const targetId = str(params.targetId)
        return this.projects.filter((p) => (!targetId || p.targetId === targetId) && !this.hiddenProjects.has(p.id))
      }
      case 'mobile.projects.manage': {
        const targetId = node?.platform === 'linux' ? 'ssh-93' : params.targetId
        const index = this.projects.findIndex((p) => p.id === params.id && p.targetId === targetId && p.path === params.path && !this.hiddenProjects.has(p.id))
        if (index < 0) throw new MockError('not_found', '项目不存在')
        if (params.action === 'hide') this.hiddenProjects.add(this.projects[index]!.id)
        else if (params.action === 'remove') this.projects.splice(index, 1)
        else if (params.action === 'trust') this.projects[index] = { ...this.projects[index]!, trusted: true }
        else throw new MockError('invalid_params', '项目操作无效')
        return null
      }
      case 'mobile.projects.add':
      case 'projects.save': {
        const targetId = str(params.targetId)
        const path = str(params.path)
        if (!targetId || !path) throw new MockError('invalid_params', '缺少目标或路径')
        const existing = this.projects.find((p) => p.targetId === targetId && p.path === path)
        if (existing && (method === 'mobile.projects.add' || params.hidden === false)) this.hiddenProjects.delete(existing.id)
        const project: Project = existing
          ? { ...existing, path, name: str(params.name, existing.name), lastOpenedAt: Date.now() }
          : {
              id: `p-${++this.counter}`,
              targetId,
              name: str(params.name) || basename(path),
              path,
              trusted: method === 'mobile.projects.add' && params.trusted === true,
              lastOpenedAt: Date.now(),
            }
        if (!existing) this.projects.push(project)
        return project
      }
      case 'server.req':
        return this.serverReq(params, node)
      case 'codex.send': {
        const agent = agentOf(params.agent ?? request.agent)
        const msg = isRecord(params.msg) ? params.msg : {}
        const access = turnAccessOverride(agent, legacyGlobalAccessMode(this.accessDefaults))
        const scoped = msg.method === 'turn/start' && isRecord(msg.params) && access
          ? { ...params, msg: { ...msg, params: { ...msg.params, ...access } } } : params
        this.codexSend(scoped, agent)
        return null
      }
      case 'mobile.turn.start': {
        const agent = agentOf(params.agent ?? request.agent)
        if (params.inheritAccess === true &&
            (this.accessDefaults === undefined || resolveAccessMode(agent, this.accessDefaults) !== params.accessMode)) {
          throw new MockError('access_mode_changed', '默认权限已更新，请检查当前访问模式后重试')
        }
        const msg = isRecord(params.msg) ? params.msg : {}
        const inner = isRecord(msg.params) ? msg.params : {}
        this.codexSend({ ...params, msg: { ...msg, params: { ...inner, ...turnAccessOverride(agent, params.accessMode) } } }, agent)
        return null
      }
      case 'mobile.traffic':
        return []
      case 'mobile.linkDrop':
        return { ok: true }
      case 'mobile.history.open':
      case 'mobile.history.read':
      case 'mobile.history.cancel':
      case 'mobile.preview':
      case 'mobile.operation.get':
      case 'mobile.queue.put':
      case 'mobile.queue.status':
      case 'mobile.queue.ack':
      case 'mobile.queue.take':
        // 浏览器模拟不宣告历史直读和后台代发，保留旧网关的回退路径供开发验证。
        throw new MockError('forbidden', '该方法不在手机网关白名单内')
    }
    return method satisfies never
  }

  private mockTerminal(method: MobileTerminalMethod, params: JsonRecord): unknown {
    const project = this.projects.find((item) => item.id === params.projectId && item.targetId === params.targetId)
    if (!project) throw new MockError('not_found', '项目不存在')
    if (method === 'mobile.term.list') {
      return { terminals: [...this.terminals.values()].filter((item) => item.project.id === project.id).map((item) => item.info) }
    }
    if (method === 'mobile.term.open') {
      const termId = `mock-terminal-${++this.counter}`
      const info: TermInfo = {
        termId, cwd: project.path, shell: '模拟终端', args: [], pid: null, backend: 'python',
        supportsResize: true, alive: true, lastSeq: 0, cols: Number(params.cols) || 80,
        rows: Number(params.rows) || 24, startedAt: Date.now(),
      }
      const terminal: MockTerminal = { project, info, attached: false, chunks: [] }
      this.terminals.set(termId, terminal)
      this.mockTerminalOutput(terminal, '模拟终端 · 文本仅回显\r\n> ')
      const account = params.accountTerminal as { kind?: AgentKind } | undefined
      return { ...info, created: true, ...(account ? { accountCommand: account.kind === 'codex' ? 'codex' : '/' } : {}) }
    }
    const terminal = this.terminals.get(str(params.termId))
    if (!terminal || terminal.project.id !== project.id) throw new MockError('term_not_found', '终端不存在')
    const { info, chunks } = terminal
    switch (method) {
      case 'mobile.term.attach': {
        terminal.attached = true
        const since = Number(params.sinceSeq) || 0
        const truncated = since + 1 < (chunks[0]?.seq ?? 0)
        return { ...info, truncated, mode: truncated ? 'resync' : 'replay', chunks: chunks.filter((chunk) => chunk.seq > since) }
      }
      case 'mobile.term.detach':
        terminal.attached = false
        return {}
      case 'mobile.term.resize':
        info.cols = Number(params.cols) || info.cols
        info.rows = Number(params.rows) || info.rows
        return { cols: info.cols, rows: info.rows, applied: true }
      case 'mobile.term.write': {
        const bytes = Uint8Array.from(atob(str(params.data)), (byte) => byte.charCodeAt(0))
        const text = new TextDecoder().decode(bytes).replace(/\x03/g, '^C\r').replace(/\r\n?|\n/g, '\r\n> ')
        if (text) this.mockTerminalOutput(terminal, text)
        return { acceptedBytes: bytes.length }
      }
      case 'mobile.term.close':
        this.terminals.delete(info.termId)
        return {}
      default:
        throw new MockError('forbidden', '未知手机终端操作')
    }
  }

  private mockTerminalOutput(terminal: MockTerminal, text: string): void {
    const { project, info, chunks } = terminal
    const chunk = { seq: ++info.lastSeq, data: mockBase64(new TextEncoder().encode(text)) }
    chunks.push(chunk)
    if (chunks.length > 128) chunks.shift()
    if (terminal.attached) {
      this.emit({
        name: 'mobile.terminal',
        payload: { targetId: project.targetId, projectId: project.id, name: 'term.data', payload: { termId: info.termId, ...chunk } },
      })
    }
  }

  private serverReq(params: JsonRecord, node?: MockNode): unknown {
    const method = str(params.method)
    if (!isMobileServerMethod(method)) throw new MockError('forbidden', '该 server.req 方法不在手机网关白名单内')
    const inner = isRecord(params.params) ? params.params : {}
    const agent = agentOf(inner.agent ?? params.agent)
    const targetId = str(params.targetId, 'local')
    switch (method) {
      case 'ping':
        return { serverVersion: '0.0.1', protocol: 1 }
      case 'fs.home':
        return { path: 'D:\\code', drives: ['C:\\', 'D:\\'] }
      case 'fs.list':
        return {
          path: str(inner.path, 'D:\\code'),
          entries: [
            { name: 'qingcode-next', kind: 'dir' },
            { name: 'notes', kind: 'dir' },
            { name: 'README.md', kind: 'file' },
          ],
        }
      case 'codex.open':
        // 模拟"目标机上没装 pi"：只影响 pi，不影响其他 Agent。
        if (agent === 'pi') throw new MockError('agent_unavailable', '未找到 pi；请先在目标机安装 pi（模拟）')
        return { initialize: { userAgent: `mock-${agent}` }, mobileThreadRecovery: agent === 'codex', lastSeq: this.seq, agentVersion: '0.0.0-mock' }
      case 'codex.attach':
        this.emitQuotaActivity(str(params.targetId, 'local'), agent, true)
        return { lastSeq: this.seq, truncated: false, mobileAccessModes: agent !== 'pi' }
      case 'codex.status':
        if (this.preview && inner.chatActivity) return { chatActive: this.preview === 'devices' && !!node?.replying }
        return { running: agent !== 'pi', mobileThreadRecovery: agent === 'codex', pid: 4242, activeTurns: 0 }
      case 'agent.authStatus':
        if (inner.details === true) {
          if (agent === 'pi') return { status: inner.provider ? 'configured' : 'providerRequired' }
          return agent === 'claude'
            ? { status: 'loggedIn', method: 'Claude.ai', email: 'review@example.com', plan: 'Max', organization: 'Studio' }
            : { status: 'loggedIn', method: 'ChatGPT', email: 'dev@example.com', plan: 'Plus' }
        }
        return { status: agent === 'pi' ? 'unknown' : 'loggedIn' }
      case 'fs.read':
        return mockRead(str(inner.path), inner)
      case 'git.workspaceInfo':
        return { root: str(inner.cwd), branch: inner.cwd === LONG_PROJECT_PATH ? 'feature/demo' : 'main', linked: inner.cwd === LONG_PROJECT_PATH }
      case 'git.pr.status':
        return { status: null }
      case 'translation.reply':
      case 'translation.read':
      case 'translation.toggle':
      case 'translation.skip':
      case 'translation.cancel':
        throw new MockError('method', 'Mock target does not support translation')
      case 'thread.search':
        return { hits: [], scanned: 0, total: 0, done: true }
      case 'thread.search.cancel':
        return {}
      case 'thread.later.set':
        throw new MockError('method', 'Mock target does not support deferral')
      case 'schedule.continuation.get':
      case 'schedule.continuation.cancel':
        return null
      case 'schedule.continuation.enable':
        throw new MockError('method', 'Mock target does not support scheduled continuation')
      case 'thread.unread.list':
        return { threads: [...(this.unread.get(targetId)?.values() ?? [])] }
      case 'thread.attention.list':
        return { threads: [] }
      case 'thread.attention.dismiss':
        return {}
      case 'thread.unread.set':
        if (typeof inner.threadId !== 'string' || !inner.threadId || typeof inner.unread !== 'boolean') {
          throw new MockError('params', 'thread.unread.set 需要 threadId 与 unread')
        }
        return { changed: this.setUnread(targetId, agent, inner.threadId, inner.unread) }
    }
    return method satisfies never
  }

  private setUnread(targetId: string, agent: AgentKind, threadId: string, unread: boolean): boolean {
    const threads = this.unread.get(targetId) ?? new Map<string, ThreadUnreadEntry>()
    const key = JSON.stringify([agent, threadId])
    if (threads.has(key) === unread) return false
    if (unread) threads.set(key, { agent, threadId, at: Date.now() })
    else threads.delete(key)
    if (threads.size) this.unread.set(targetId, threads)
    else this.unread.delete(targetId)
    this.emit({ name: 'server.evt', payload: { targetId, name: 'thread.unread', payload: { agent, threadId, unread } } })
    return true
  }

  private codexSend(params: JsonRecord, agent: AgentKind): void {
    const targetId = str(params.targetId, 'local')
    const msg = params.msg
    if (!isRecord(msg) || typeof msg.method !== 'string') return
    const id = msg.id
    const inner = isRecord(msg.params) ? msg.params : {}
    const threads = this.threadsFor(agent)
    const threadId = str(inner.threadId, threads[0] ? str(threads[0].id) : 't-demo')
    const nowSec = Math.floor(Date.now() / SECOND)
    const recv = (payload: unknown) => this.recv(targetId, agent, payload)
    // 与 server 一致：三个 Agent 都支持归档（Claude/pi 由 server 的 archiveStore 记录）。
    const archiveKey = (id: unknown) => `mock.archive:${JSON.stringify([targetId, agent, id])}`
    const key = JSON.stringify([targetId, agent, threadId])
    const turns = this.turns.get(key) ?? []
    const last = turns.at(-1)
    const active = last?.status === 'inProgress' ? last : null
    const history = (): MockTurn[] => !this.revertedHistory.has(key) && (threadId === 't-demo' || threadId === 'c-demo' || threadId === 't-srv') ? [
      {
        id: `turn-history-${threadId}`, status: 'completed',
        items: [
          { type: 'userMessage', id: `u-${threadId}`, content: [{ type: 'text', text: '你好' }] },
          {
            type: 'agentMessage',
            id: `a-${threadId}`,
            text: `你好！这是 ${agentLabel(agent)} 的模拟历史消息，可点击 [README.md](README.md:3) 或 \`apps/mobile/web/src/store.ts:42\` 查看文件。`,
          },
        ],
      },
      ...turns,
    ] : turns

    switch (msg.method) {
      case 'thread/list': {
        const cwds = Array.isArray(inner.cwd) ? inner.cwd : typeof inner.cwd === 'string' ? [inner.cwd] : null
        const data = threads.filter((thread) => {
          const archived = this.readStorage(archiveKey(thread.id)) === '1'
          return (!cwds || cwds.includes(thread.cwd)) && archived === (inner.archived === true)
        })
        recv({ id, result: { data } })
        return
      }
      case 'thread/archive':
      case 'thread/unarchive': {
        if (!threads.some((thread) => thread.id === threadId)) {
          recv({ id, error: { code: -32602, message: '对话不存在' } })
        } else {
          const archived = msg.method === 'thread/archive'
          this.writeStorage(archiveKey(threadId), archived ? '1' : null)
          recv({ id, result: {} })
          recv({ method: archived ? 'thread/archived' : 'thread/unarchived', params: { threadId } })
        }
        return
      }
      case 'thread/name/set': {
        const thread = threads.find((item) => item.id === threadId)
        const name = str(inner.name).trim()
        if (agent !== 'codex' || !thread || !name) {
          recv({ id, error: { code: -32602, message: '无法重命名对话' } })
        } else {
          thread.name = name
          recv({ id, result: {} })
          recv({ method: 'thread/name/updated', params: { threadId, threadName: name } })
        }
        return
      }
      case 'thread/start': {
        const created = {
          id: `${agent === 'codex' ? 't' : agent}-${++this.counter}`,
          cwd: str(inner.cwd),
          name: '',
          preview: '',
          updatedAt: nowSec,
          turns: [],
          status: { type: 'idle' },
        }
        threads.unshift(created)
        const thread = { ...created, ephemeral: inner.ephemeral === true }
        recv({ id, result: { thread } })
        recv({ method: 'thread/started', params: { thread } })
        return
      }
      case 'thread/revert': {
        const thread = threads.find((entry) => entry.id === threadId)
        const allTurns = history()
        const before = allTurns.findIndex((turn) => turn.id === inner.beforeTurnId)
        if (!thread || before < 0 || active) {
          recv({ id, error: { code: -32602, message: '无法回退所选轮次' } })
          return
        }
        this.revertedHistory.add(key)
        this.turns.set(key, allTurns.slice(0, before))
        recv({ method: 'thread/reverted', params: { threadId, beforeTurnId: inner.beforeTurnId } })
        recv({ id, result: { thread: { ...thread, turns: [], status: { type: 'idle' } } } })
        return
      }
      case 'thread/fork': {
        if (!AGENT_CAPABILITIES[agent].fork) {
          recv({ id, error: { code: -32601, message: '当前 Agent 不支持对话分支' } })
          return
        }
        const source = threads.find((entry) => entry.id === threadId)
        const sourceTurns = history()
        const end = inner.lastTurnId ? sourceTurns.findIndex((turn) => turn.id === inner.lastTurnId) : sourceTurns.length - 1
        if (!source || (inner.lastTurnId && (end < 0 || sourceTurns[end]?.status === 'inProgress'))) {
          recv({ id, error: { code: -32602, message: '无法从指定轮次创建分支' } })
          return
        }
        const branchTurns = structuredClone(sourceTurns.slice(0, end + 1)).map((turn) =>
          turn.status === 'inProgress' ? { ...turn, status: 'interrupted' as const } : turn)
        const created = { id: `t-${++this.counter}`, cwd: source.cwd, name: '', preview: source.preview, updatedAt: nowSec }
        threads.unshift(created)
        this.turns.set(JSON.stringify([targetId, agent, created.id]), branchTurns)
        const thread = { ...created, status: { type: 'idle' }, turns: inner.excludeTurns === true ? [] : branchTurns }
        recv({ id, result: { thread } })
        recv({ method: 'thread/started', params: { thread } })
        return
      }
      case 'thread/resume':
      case 'thread/read':
        recv({
          id,
          result: {
            thread: {
              id: threadId,
              path: threads.find((thread) => thread.id === threadId)?.path ?? null,
              cwd: '',
              name: '',
              preview: '',
              updatedAt: nowSec,
              status: { type: active ? 'active' : 'idle' },
              turns: inner.excludeTurns === true || inner.includeTurns === false ? [] : history(),
            },
          },
        })
        return
      case 'thread/turns/list': {
        const offset = Math.max(0, Number(inner.cursor) || 0)
        const limit = Math.max(1, Number(inner.limit) || 8)
        const ordered = inner.sortDirection === 'desc' ? [...history()].reverse() : history()
        const data = ordered.slice(offset, offset + limit)
        recv({ id, result: { data, nextCursor: offset + limit < ordered.length ? String(offset + limit) : null, backwardsCursor: null } })
        return
      }
      case 'thread/compact/start': {
        if (active) {
          recv({ id, error: { code: -32602, message: '当前无法压缩对话' } })
          return
        }
        const item = { type: 'contextCompaction', id: `compact-${++this.counter}` }
        const turn: MockTurn = { id: `turn-${this.counter}`, status: 'inProgress', items: [item] }
        turns.push(turn)
        this.turns.set(key, turns)
        recv({ id, result: {} })
        setTimeout(() => {
          if (turn.status !== 'inProgress') return
          recv({ method: 'turn/started', params: { threadId, turn: { ...turn, items: [] } } })
          recv({ method: 'item/started', params: { threadId, turnId: turn.id, item } })
          setTimeout(() => {
            if (turn.status !== 'inProgress') return
            turn.status = 'completed'
            recv({ method: 'item/completed', params: { threadId, turnId: turn.id, item } })
            recv({ method: 'turn/completed', params: { threadId, turn } })
          }, 240)
        }, 80)
        return
      }
      case 'turn/start':
        if (active) {
          recv({ id, error: { code: -32602, message: '已有一轮正在运行，请等待完成' } })
          return
        }
        this.lastTurnParams = { agent, ...inner }
        this.turns.set(key, turns)
        this.simulateTurn(targetId, agent, threadId, id, inner, turns)
        return
      case 'turn/steer': {
        if (!active || active.id !== inner.expectedTurnId) {
          recv({ id, error: { code: -32602, message: '当前轮次已变化，请重新发送' } })
          return
        }
        const item = {
          type: 'userMessage',
          id: `steer-${++this.counter}`,
          clientId: str(inner.clientUserMessageId) || null,
          content: Array.isArray(inner.input) ? inner.input : [],
          steering: 'currentTurn',
        }
        active.items.push(item)
        recv({ id, result: { turnId: active.id } })
        recv({ method: 'item/completed', params: { threadId, turnId: active.id, item } })
        return
      }
      case 'qingcode/thread/recover':
        if (inner.mode !== 'switch') {
          if (!active || active.id !== inner.turnId) {
            recv({ id, error: { code: -32602, message: '当前轮次已变化' } })
            return
          }
          active.status = 'interrupted'
          recv({ method: 'turn/completed', params: { threadId, turn: active } })
        }
        recv({ id, result: { threadId, reconnected: inner.mode !== 'fork' } })
        return
      case 'turn/interrupt':
        if (!active || active.id !== inner.turnId) {
          recv({ id, error: { code: -32602, message: '当前轮次已变化' } })
          return
        }
        active.status = 'interrupted'
        recv({ id, result: {} })
        recv({ method: 'turn/completed', params: { threadId, turn: active } })
        return
      case 'model/list':
        if (agent === 'pi') {
          recv({ id, error: { code: -32601, message: 'Method not found' } })
          return
        }
        recv({ id, result: { data: MOCK_MODELS[agent], nextCursor: null } })
        return
      case 'qingcode/claude/quota/read':
      case 'account/rateLimits/read':
        if (agent === 'claude') {
          recv({ id, result: { rateLimits: this.claudeRateLimits.get(targetId) ?? { primary: null, secondary: null } } })
          return
        }
        if (agent === 'pi') {
          recv({ id, error: { code: -32601, message: 'Method not found' } })
          return
        }
        recv({
          id,
          result: {
            rateLimitsByLimitId: {
              codex: {
                limitId: 'codex',
                primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: nowSec + 5400 },
                secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: nowSec + 86_400 },
                credits: { hasCredits: false, unlimited: false, balance: '0' },
              },
            },
            rateLimitResetCredits: {
              availableCount: this.resetCredits.length,
              credits: this.resetCredits.map((creditId) => ({
                id: creditId, resetType: 'codexRateLimits', status: 'available',
                grantedAt: nowSec - 86_400, expiresAt: nowSec + 7 * 86_400, title: null, description: null,
              })),
            },
          },
        })
        return
      case 'account/rateLimitResetCredit/consume': {
        const index = typeof inner.creditId === 'string' ? this.resetCredits.indexOf(inner.creditId) : 0
        const used = index >= 0 && this.resetCredits.splice(index, 1).length > 0
        recv({ id, result: { outcome: used ? 'reset' : 'noCredit' } })
        return
      }
      case 'account/read':
        recv({
          id,
          result: { account: { type: 'chatgpt', email: 'dev@example.com', planType: 'plus', workspaceName: '' } },
        })
        return
      case 'account/usage/read': {
        if (agent !== 'codex') {
          recv({ id, error: { code: -32601, message: 'Method not found' } })
          return
        }
        const day = 86_400_000
        const daily = [42_000, 0, 88_500, 120_300, 65_000, 210_000, 96_400].map((tokens, index) => ({
          startDate: new Date(Date.now() - (6 - index) * day).toISOString().slice(0, 10),
          tokens,
        }))
        recv({
          id,
          result: {
            summary: { lifetimeTokens: 18_640_000, peakDailyTokens: 452_000, longestRunningTurnSec: 1260, currentStreakDays: 5, longestStreakDays: 23 },
            dailyUsageBuckets: daily,
          },
        })
        return
      }
      default:
        recv({ id, error: { code: -32601, message: 'Method not found' } })
    }
  }

  /** 最近一次 turn/start 的参数（含 agent），供单测核对模型覆盖项。 */
  lastTurnParams: JsonRecord | null = null
  holdNextReply = false

  private threadsFor(agent: AgentKind): JsonRecord[] {
    let list = this.threads.get(agent)
    if (!list) {
      list = []
      this.threads.set(agent, list)
    }
    return list
  }

  private simulateTurn(targetId: string, agent: AgentKind, threadId: string, id: unknown, params: JsonRecord, turns: MockTurn[]): void {
    const turnId = `turn-${++this.counter}`
    const itemId = `item-${this.counter}`
    const changeId = `change-${this.counter}`
    const input = Array.isArray(params.input) ? params.input : []
    const userText = input
      .map((entry) => (isRecord(entry) ? str(entry.text) : ''))
      .filter(Boolean)
      .join('\n')
    const answer = `收到：${userText || '（空消息）'}\n\n这是 ${agentLabel(agent)} 模拟的 **Markdown** 回复，改动见 [store.ts](apps/mobile/web/src/store.ts#L12)，也可以点 \`README.md:3\`。`
    const chunks = answer.match(/[\s\S]{1,12}/g) ?? [answer]
    const nowSec = Math.floor(Date.now() / SECOND)
    const change = {
      type: 'fileChange',
      id: changeId,
      status: 'completed',
      changes: [{ path: 'apps/mobile/web/src/store.ts', kind: { type: 'update' }, diff: mockDiff('apps/mobile/web/src/store.ts') }],
    }
    const recv = (payload: unknown) => this.recv(targetId, agent, payload)
    const user = { type: 'userMessage', id: `u-${turnId}`, clientId: str(params.clientUserMessageId) || null, content: input,
      ...(params.qingcodeInsert === true ? { sendMode: 'insert' } : {}) }
    const reply = { type: 'agentMessage', id: itemId, text: '', status: 'inProgress' }
    const turn: MockTurn = { id: turnId, status: 'inProgress', items: [user] }
    turns.push(turn)

    recv({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
    recv({ method: 'turn/started', params: { threadId, turnId, turn } })
    if (this.holdNextReply) { this.holdNextReply = false; return }
    // 消息含"慢"时先跑一条命令再放慢流式输出，便于在浏览器里看运行中的界面。
    const slow = /慢|slow/i.test(userText)
    const step = slow ? 900 : 35
    let delay = 60
    const startReply = () => {
      if (turn.status !== 'inProgress') return
      turn.items.push(change, reply)
      recv({ method: 'item/completed', params: { threadId, turnId, itemId: changeId, item: change } })
      recv({ method: 'item/started', params: { threadId, turnId, itemId, item: reply } })
    }
    if (slow) {
      const commandId = `cmd-${this.counter}`
      const command = { type: 'commandExecution', id: commandId, command: 'pnpm test', cwd: '', status: 'inProgress', aggregatedOutput: '' }
      turn.items.push(command)
      recv({ method: 'item/started', params: { threadId, turnId, itemId: commandId, item: command } })
      setTimeout(() => {
        if (turn.status !== 'inProgress') return
        // 消息再含"失败"时让命令以非零退出，用来看失败摘要的样式。
        const failed = /失败|fail/i.test(userText)
        Object.assign(command, failed
          ? { status: 'failed', exitCode: 1, aggregatedOutput: 'FAIL store.test.ts\n  expected 1 to be 2' }
          : { status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
        recv({ method: 'item/completed', params: { threadId, turnId, itemId: commandId, item: command } })
        startReply()
      }, 2500)
      delay += 2600
    } else {
      startReply()
    }
    for (const chunk of chunks) {
      setTimeout(() => {
        if (turn.status !== 'inProgress') return
        reply.text += chunk
        recv({ method: 'item/agentMessage/delta', params: { threadId, itemId, delta: chunk } })
      }, delay)
      delay += step
    }
    setTimeout(() => {
      if (turn.status !== 'inProgress') return
      reply.status = 'completed'
      turn.status = 'completed'
      recv({ method: 'item/completed', params: { threadId, itemId, item: reply } })
      recv({ method: 'turn/completed', params: { threadId, turn } })
      recv({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId, turnId, tokenUsage: {
            total: { totalTokens: 128 },
            last: { totalTokens: 128 },
            ...(agent === 'codex' ? { modelContextWindow: 1024 }
              : { modelContextWindow: null, estimatedCostUsd: 0.012, estimated: true }),
          },
        },
      })
      if (agent === 'codex') {
        recv({
          method: 'account/rateLimits/updated',
          params: {
            rateLimits: {
              primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: nowSec + 5400 },
              secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: nowSec + 86_400 },
            },
          },
        })
      } else if (agent === 'claude') {
        const rateLimits = { observedAt: Date.now(), primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: nowSec + 2700 } }
        this.claudeRateLimits.set(targetId, rateLimits)
        recv({
          method: 'account/rateLimits/updated',
          params: { rateLimits },
        })
      }
    }, delay + 40)
  }

  private scheduleTargetStates(targetId: string): void {
    const id = targetId || 'local'
    this.emit({ name: 'target.state', payload: { id, state: 'connecting' } })
    setTimeout(() => this.emit({ name: 'target.state', payload: { id, state: 'deploying' } }), 120)
    setTimeout(() => this.emit({ name: 'target.state', payload: { id, state: 'ready' } }), 260)
  }

  private recv(targetId: string, agent: AgentKind, msg: unknown): void {
    const response = isRecord(msg) && !msg.method && ('result' in msg || 'error' in msg)
    if (isRecord(msg) && msg.method === 'turn/completed' && isRecord(msg.params) && typeof msg.params.threadId === 'string') {
      this.setUnread(targetId, agent, msg.params.threadId, true)
    }
    this.emit({ name: 'codex.recv', payload: { targetId, seq: response ? null : ++this.seq, msg, agent } })
    if (isRecord(msg) && (msg.method === 'turn/started' || msg.method === 'turn/completed')) {
      if (msg.method === 'turn/completed') this.lastQuotaActivity.set(JSON.stringify([targetId, agent]), Date.now())
      this.emitQuotaActivity(targetId, agent, false)
    }
  }

  private emitQuotaActivity(targetId: string, agent: AgentKind, attached: boolean): void {
    if (!AGENT_CAPABILITIES[agent].rateLimits) return
    const scope = JSON.stringify([targetId, agent])
    const last = this.lastQuotaActivity.get(scope)
    const active = [...this.turns].some(([key, turns]) => key.startsWith(`${scope.slice(0, -1)},`) && turns.at(-1)?.status === 'inProgress')
    this.emit({ name: 'server.evt', payload: {
      targetId, name: QUOTA_ACTIVITY_EVENT, payload: { agent, active, idleForMs: last === undefined ? null : Date.now() - last, attached },
    } })
  }

  private emit(event: GatewayEvent): void {
    for (const stream of this.streams.values()) {
      this.hub.deliver(JSON.stringify({ stream: stream.id, event }))
    }
  }

  private closeStream(id: string, error: string | null): void {
    const stream = this.streams.get(id)
    if (!stream) return
    if (stream.heartbeat) clearInterval(stream.heartbeat)
    this.streams.delete(id)
    this.hub.deliver(JSON.stringify({ stream: id, closed: true, error }))
  }

  private reply(id: number, result: unknown): void {
    this.hub.deliver(JSON.stringify({ id, ok: true, result }))
  }

  private replyError(id: number, code: string, message: string): void {
    this.hub.deliver(JSON.stringify({ id, ok: false, error: message, code }))
  }

  private storageKey(key: string): string {
    return `${STORAGE_PREFIX}${this.preview ? this.preview + ':' : ''}${key}`
  }

  private readStorage(key: string): string | null {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(this.storageKey(key))
    }
    return this.memory.get(key) ?? null
  }

  private writeStorage(key: string, value: string | null): void {
    if (typeof localStorage !== 'undefined') {
      if (value === null) localStorage.removeItem(this.storageKey(key))
      else localStorage.setItem(this.storageKey(key), value)
      return
    }
    if (value === null) this.memory.delete(key)
    else this.memory.set(key, value)
  }
}

export function createMockPort(hub: NativeCallbacks, preview?: 'devices' | 'idle'): NativePort {
  return new MockNativePort(hub, preview)
}
