import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS, isAgentKind, parseDelegationBridgeAction, parseProjectBridgeAction,
  type AgentKind, type ServerMessage,
} from '@qn/protocol'
import { IpcClient, IpcRequestError } from './client'
import { AgentHostError } from './agentHost'
import { resolvePaths } from './paths'
import { WorkspaceError } from './workspace/index'
import { gitRoot } from './workspace/git/run'
import { nativeAgentCwd } from './workspace/paths'

interface Route {
  id: string
  owner: number
  send: (frame: ServerMessage) => void
  agent?: AgentKind
}

type TerminalRoute = Pick<Route, 'owner' | 'send'>

export type TerminalDelegationOrigin = {
  owner: string
  termId: string
  scope: string
  agent: AgentKind
  cwd: string
  thread?: string
  active(): boolean
}

interface Pending {
  route: TerminalRoute
  caller: number
  finish: (reply?: Record<string, unknown>) => void
}

export class ProjectBridge {
  private readonly routes = new Map<string, Route>()
  private readonly owners = new Map<number, Map<AgentKind | undefined, Route>>()
  private readonly terminalRoutes = new Map<string, TerminalRoute>()
  private readonly terminalOwners = new Map<number, string>()
  private readonly pending = new Map<string, Pending>()

  open(owner: number, send: Route['send'], stateDir: string, agent?: AgentKind) {
    const owned = this.owners.get(owner) ?? new Map<AgentKind | undefined, Route>()
    let route = owned.get(agent)
    if (!route) {
      route = { id: randomUUID(), owner, send, agent }
      this.routes.set(route.id, route)
      owned.set(agent, route)
      this.owners.set(owner, owned)
    }
    // 返回 argv，调用方按目标 shell 转义。路由号只选连接，CLI 还须通过本机 IPC 鉴权。
    return {
      argv: [process.execPath, process.argv[1]!, agent ? 'agents' : 'projects', '--state-dir', stateDir, '--route', route.id],
      shell: process.platform === 'win32' ? 'powershell' : 'posix',
      ...(agent && process.env.ELECTRON_RUN_AS_NODE === '1' ? { electronAsNode: true } : {}),
    }
  }

  openTerminal(owner: number, send: Route['send'], key: unknown): { terminalDelegation: true } {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
      throw new WorkspaceError('params', '终端派发路由无效。')
    }
    if (this.terminalOwner(owner) === key) return { terminalDelegation: true }
    this.closeTerminalRoute(owner)
    const previous = this.terminalRoutes.get(key)
    if (previous) this.closeTerminalRoute(previous.owner)
    this.terminalRoutes.set(key, { owner, send })
    this.terminalOwners.set(owner, key)
    return { terminalDelegation: true }
  }

  terminalOwner(owner: number): string | undefined {
    return this.terminalOwners.get(owner)
  }

  private closeTerminalRoute(owner: number): void {
    const key = this.terminalOwners.get(owner)
    if (!key) return
    const route = this.terminalRoutes.get(key)
    this.terminalOwners.delete(owner)
    if (route?.owner !== owner) return
    this.terminalRoutes.delete(key)
    for (const pending of this.pending.values()) {
      if (pending.route === route) pending.finish()
    }
  }

  async call(caller: number, params: Record<string, unknown>, resolveTerminal?: (handle: string) => TerminalDelegationOrigin | undefined) {
    const classic = typeof params.route === 'string' ? this.routes.get(params.route) : undefined
    const delegation = params.kind === 'delegation'
    const viaTerminal = params.terminal !== undefined
    const terminal = delegation && typeof params.terminal === 'string' ? resolveTerminal?.(params.terminal) : undefined
    if (viaTerminal && (!terminal?.active() || params.route !== undefined || params.thread !== undefined)) {
      throw new WorkspaceError('params', '终端派发工具已失效，请在已授权的 QingCode Agent 终端中使用。')
    }
    const route = terminal ? this.terminalRoutes.get(terminal.owner) : classic
    const agent = terminal?.agent ?? classic?.agent
    const action = delegation && isAgentKind(agent) ? parseDelegationBridgeAction(params.action)
      : !delegation && !agent ? parseProjectBridgeAction(params.action) : undefined
    const thread = terminal?.thread ?? params.thread
    if (delegation && thread !== undefined &&
        (typeof thread !== 'string' || !thread.trim() || thread.length > 4096 || thread.includes('\0'))) {
      throw new WorkspaceError('params', '主控会话 id 无效。')
    }
    if (delegation && (!route || !action)) throw new WorkspaceError('params', '派发工具不可用，请在已授权的对话中重新发起请求。')
    if (!route || !action) throw new WorkspaceError('params', '项目工具不可用，请在已授权的对话中重新发起请求。')
    if (this.pending.size >= 32) throw new WorkspaceError('params', '项目工具正忙，请稍后重试。')
    const id = randomUUID()
    const reply = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      const timer = setTimeout(() => finish(), PROJECT_BRIDGE_TIMEOUT_MS)
      const finish = (value?: Record<string, unknown>) => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(value)
      }
      this.pending.set(id, { route, caller, finish })
      route.send({ t: 'evt', name: PROJECT_BRIDGE.event, payload: {
        id, action, ...(delegation ? { kind: 'delegation', agent, thread } : {}),
        ...(terminal ? { terminal: { id: terminal.termId, scope: terminal.scope, cwd: terminal.cwd } } : {}),
      } })
    })
    if (terminal && !terminal.active()) throw new AgentHostError('closed', '主控终端或会话已切换。')
    if (!reply && delegation) throw new AgentHostError('timeout', '电脑未返回派发操作结果，请先查询任务列表。')
    if (!reply) throw new WorkspaceError('params', '电脑未返回项目操作结果，请先查询项目列表。')
    return reply
  }

  reply(owner: number, params: Record<string, unknown>): void {
    if (typeof params.id !== 'string' || typeof params.ok !== 'boolean') return
    const call = this.pending.get(params.id)
    if (call?.route.owner === owner) call.finish(params)
  }

  close(client: number): void {
    this.closeTerminalRoute(client)
    const owned = this.owners.get(client)
    if (owned) {
      this.owners.delete(client)
      for (const route of owned.values()) this.routes.delete(route.id)
    }
    for (const call of this.pending.values()) {
      if (call.route.owner === client || call.caller === client) call.finish()
    }
  }
}

function contained(root: string, path: string): boolean {
  const suffix = relative(root, path)
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
}

function isAbsoluteDirectory(path: string): boolean {
  // Windows 的 \foo 依赖当前盘符，不适合用作持久项目路径或信任边界。
  return isAbsolute(path) && (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path))
}

export async function resolveBridgeDirectory(params: Record<string, unknown>) {
  const { trustRoot } = params
  const path = params.native === true && typeof params.path === 'string' ? nativeAgentCwd(params.path) : params.path
  if (typeof path !== 'string' || !isAbsoluteDirectory(path) || path !== path.trim()) {
    throw new WorkspaceError('params', '需要目标机上的绝对目录路径。')
  }
  const actual = await realpath(path).catch(() => undefined)
  if (!actual || !(await stat(actual).catch(() => undefined))?.isDirectory()) {
    throw new WorkspaceError('not_found', '目标机上的目录不存在或无法访问。')
  }
  // 用真实项目路径和用户保存的目录边界比较，目录链接不能把信任扩展到边界以外。
  const withinTrustRoot = typeof trustRoot === 'string' && isAbsoluteDirectory(trustRoot) &&
    contained(resolve(trustRoot), resolve(path)) && contained(resolve(trustRoot), actual)
  const git = params.git === true ? await gitRoot(actual).then(() => true, () => false) : undefined
  return { path: actual, windows: process.platform === 'win32', withinTrustRoot, ...(git === undefined ? {} : { git }) }
}

const PROJECT_HELP = [
  'Use this command from a QingCode SSH conversation to manage projects on the desktop that owns the connection.',
  '  list',
  '  add [absolute-directory] [--name <display-name>]',
  '  remove <project-id>',
  'Use add without a path for the current working directory. For removal, resolve the exact project with list first.',
  'Invoke a write only when the user asks for it. Removal unregisters the project and keeps its files.',
  'The desktop decides trust. Read the JSON ok field and report the returned project and trusted state.',
  'If shell approval is required, use the normal approval flow. If a write times out, list before retrying.',
].join('\n')

export async function runProjectCli(args: string[]): Promise<void> {
  if ((args.length === 1 && args[0] === '--help') || (args.length === 5 && ['skill', '--help'].includes(args[4]!))) {
    process.stdout.write(PROJECT_HELP + '\n')
    return
  }
  let client: IpcClient | undefined
  try {
    const [stateFlag, stateDir, routeFlag, route, operation, ...rest] = args
    if (stateFlag !== '--state-dir' || !stateDir || routeFlag !== '--route' || !route) throw new Error('Missing QingCode connection. Use the command provided in the chat.')
    let action
    if (operation === 'list' && rest.length === 0) action = { operation }
    if (operation === 'remove' && rest.length === 1) action = { operation, id: rest[0] }
    if (operation === 'add') {
      const path = rest[0] && rest[0] !== '--name' ? rest.shift()! : process.cwd()
      if (!isAbsoluteDirectory(path)) throw new Error('Use an absolute directory on the SSH host.')
      if (rest.length === 0) action = { operation, path }
      else if (rest.length === 2 && rest[0] === '--name') action = { operation, path, name: rest[1] }
    }
    if (!parseProjectBridgeAction(action)) throw new Error('Invalid project command. Use --help for usage.')
    client = await IpcClient.connect(resolvePaths(stateDir))
    const result = await client.request(PROJECT_BRIDGE.call, { route, action }, PROJECT_BRIDGE_TIMEOUT_MS + 1500) as Record<string, unknown>
    // 请求 id 仅用于内部关联，CLI 返回业务结果或结构化错误。
    process.stdout.write(JSON.stringify(result.ok === true ? { ok: true, data: result.data } : { ok: false, error: result.error }) + '\n')
    if (result.ok !== true) process.exitCode = 1
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: {
      code: error instanceof IpcRequestError ? error.code : 'project_cli',
      message: error instanceof Error ? error.message : 'The project command failed.',
    } }) + '\n')
    process.exitCode = 1
  } finally {
    client?.close()
  }
}
