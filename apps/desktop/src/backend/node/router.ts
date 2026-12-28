import { scopedThreadParams } from '../threadToolAccess'
// 节点网关的 RouterGateway：只有 `local` 一个目标，请求经本机 IPC 交给 daemon。
import { isAgentAuthStatus, parseCcusageReport, USAGE_REPORT_AGENTS, type AgentAuthReadings, type UsageReports } from '@qn/codex-client'
import {
  agentSdkSelected, isAgentKind, isPluginManagementMethod, parseMobileProjectAdd,
  type AgentKind, type NodeProject, type NodeProjectOp,
} from '@qn/protocol'
import { comparablePath, normalizeProjectPath, projectName } from '../../../../../packages/server/src/account/projects'
import type { Project, Target } from '../../shared/backendApi'
import { agentRuntime } from '../../shared/agentOpenConfig'
import { registerPluginMethods } from '../registerPlugins'
import { BackendRouter, RouterError } from '../router'
import { sanitizeAppSettings } from '../settings/appSettings'
import type { TargetManager } from '../targets'

export type NodeDaemon = {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>
  codexSend(msg: unknown, agent: AgentKind): void
}

export type NodeRouterOptions = {
  daemon: NodeDaemon
  /** 插件包缓存目录 */
  directory: string
  name: string
  /** 电脑经 node.prefs.put 下发的设置 */
  prefs(): unknown
}

/** 手机白名单之外、只供本机管理的方法，网关内部也不转发。 */
const DENIED = /^(?:projects\.bridge\.|server\.|direct\.|node\.|agent\.(?:restart|install|update)$|codex\.mcpReload$|claude\.statusline\.)/
const PLUGIN_TIMEOUT_MS = 10 * 60_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function localId(value: unknown): void {
  if (value !== 'local') throw new RouterError('not_found', '目标不存在')
}

function toProject(project: NodeProject, all: readonly NodeProject[]): Project {
  const { groupPath, group, addedFromMobile: _addedFromMobile, trustedFromMobile: _trustedFromMobile, ...rest } = project
  const parent = groupPath === undefined ? undefined
    : all.find((item) => item.group && comparablePath(item.path) === comparablePath(groupPath))
  return { ...rest, targetId: 'local', ...(group ? { group: true as const } : {}), ...(parent ? { groupId: parent.id } : {}) }
}

export function createNodeRouter(options: NodeRouterOptions): BackendRouter {
  const router = new BackendRouter()
  const { daemon } = options
  const authReadings: AgentAuthReadings = {}

  const forward = async (method: string, params?: unknown, timeoutMs?: number): Promise<unknown> => {
    try {
      return await daemon.request(method, params, timeoutMs)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      throw new RouterError(typeof code === 'string' ? code : 'internal', error instanceof Error ? error.message : String(error))
    }
  }
  const listProjects = async (): Promise<NodeProject[]> =>
    (await forward('node.projects.list') as { projects: NodeProject[] }).projects

  router.register('server.req', async (params) => {
    if (!isRecord(params) || typeof params.method !== 'string' || !params.method) {
      throw new RouterError('invalid_params', 'server.req 参数无效')
    }
    localId(params.targetId)
    const { method, params: args } = params
    if (DENIED.test(method) || isPluginManagementMethod(method)) {
      throw new RouterError('forbidden', '账户节点不提供这项操作')
    }
    if (method === 'thread.search' || method === 'git.worktree.landed' || method === 'git.pr.status') {
      const prefs = sanitizeAppSettings(options.prefs() ?? {}).agents.local
      return forward(method, scopedThreadParams(method, args, await listProjects(), prefs))
    }
    if (method === 'schedule.continuation.enable') {
      if (!isRecord(args) || (args.agent !== 'codex' && args.agent !== 'claude') || typeof args.cwd !== 'string') {
        throw new RouterError('invalid_params', '所选对话不支持重置后继续')
      }
      const cwd = comparablePath(args.cwd)
      const project = (await listProjects()).find((item) => item.trusted && !item.hidden && comparablePath(item.path) === cwd)
      if (!project) throw new RouterError('forbidden', '仅受信任的项目可以保存或运行定时任务')
      const prefs = sanitizeAppSettings(options.prefs() ?? {}).agents.local?.[args.agent]
      if (prefs?.enabled === false) throw new RouterError('forbidden', '目标中的 Agent 已停用')
      if (args.agent === 'claude' && !agentSdkSelected('claude', prefs)) {
        throw new RouterError('forbidden', '请在目标设置中选择 Claude SDK 对话后再安排发送')
      }
      return forward(method, { ...args, cwd: project.path, runtime: agentRuntime(args.agent, prefs?.path, prefs?.configDir) })
    }
    const result = await forward(method, args)
    if (method === 'agent.authStatus' && isRecord(result) && isAgentAuthStatus(result.status)) {
      const agent = isRecord(args) && isAgentKind(args.agent) ? args.agent : 'codex'
      authReadings[agent] = { status: result.status }
    }
    return result
  })

  router.register('codex.send', (params) => {
    if (!isRecord(params)) throw new RouterError('invalid_params', '缺少目标或 Agent RPC 消息')
    localId(params.targetId)
    try {
      daemon.codexSend(params.msg, isAgentKind(params.agent) ? params.agent : 'codex')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      throw new RouterError(typeof code === 'string' ? code : 'internal', error instanceof Error ? error.message : String(error))
    }
  })

  router.register('settings.get', () => sanitizeAppSettings(options.prefs() ?? {}))

  router.register('targets.list', () => [
    { id: 'local', kind: 'local', name: options.name, connectionState: 'ready' } as Target,
  ])

  router.register('target.connect', (params) => {
    localId(isRecord(params) ? params.id : undefined)
    router.emit('target.state', { id: 'local', state: 'ready' })
  })

  router.register('target.disconnect', () => {
    throw new RouterError('forbidden', '账户节点不能断开本机')
  })

  router.register('mobile.agentAuth', (params) => {
    localId(isRecord(params) ? params.id : undefined)
    return authReadings
  })

  router.register('projects.list', async (params) => {
    if (params?.targetId !== undefined) localId(params.targetId)
    const projects = await listProjects()
    return projects.map((project) => toProject(project, projects)).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  })

  router.register('projects.save', async (params) => {
    const input: Record<string, unknown> = isRecord(params) ? params : {}
    localId(input.targetId)
    const path = typeof input.path === 'string' ? normalizeProjectPath(input.path) : ''
    if (!path) throw new RouterError('invalid_params', '项目路径不能为空')
    const key = comparablePath(path)
    const current = (await listProjects()).find((item) => comparablePath(item.path) === key)
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : current?.name ?? projectName(path)
    const { id: _id, ...existing } = current ?? { id: '', trusted: false }
    const op: NodeProjectOp = { op: 'upsert', project: { ...existing, path, name, ...(input.hidden === false ? { hidden: false } : {}), lastOpenedAt: Date.now() } }
    const { projects } = await forward('node.projects.apply', { ops: [op] }) as { projects: NodeProject[] }
    const saved = projects.find((item) => comparablePath(item.path) === key)
    if (!saved) throw new RouterError('internal', '项目保存失败')
    return toProject(saved, projects)
  })

  router.register('mobile.projects.add', async (params) => {
    const input = parseMobileProjectAdd(params)
    if (!input) throw new RouterError('invalid_params', '项目路径或信任选择无效')
    const { targetId, path, trusted } = input
    localId(targetId)
    const { projects } = await forward('node.projects.add', { path, trusted }) as { projects: NodeProject[] }
    const saved = projects.find((item) => comparablePath(item.path) === comparablePath(path))
    if (!saved) throw new RouterError('internal', '项目保存失败')
    return toProject(saved, projects)
  })

  router.register('mobile.projects.manage', async ({ id, targetId, path, action }) => {
    localId(targetId)
    await forward('node.projects.manage', { id, path, action })
  })

  router.register('usageReports.list', async (params) => {
    localId(params?.targetId)
    const { agent, preferLive, refresh, timeZone } = params ?? {}
    if (agent !== undefined && !isAgentKind(agent)) throw new RouterError('invalid_params', '未知 Agent')
    const reports: UsageReports = {}
    if (preferLive !== true) return reports
    const preferences = sanitizeAppSettings(options.prefs() ?? {}).agents.local
    const enabled = (agent ? [agent] : USAGE_REPORT_AGENTS).filter((kind) => preferences?.[kind]?.enabled !== false)
    const live = await Promise.all(enabled.map(async (kind) => {
      const configDir = preferences?.[kind]?.configDir
      try {
        const report = parseCcusageReport(await forward('plugins.ccusageRead', {
          agent: kind, ...(configDir ? { configDir } : {}), ...(refresh ? { refresh } : {}), ...(timeZone ? { timeZone } : {}),
        }))
        if (report) reports[kind] = report
        return report
      } catch {
        // 没有工具或读取失败时只是不显示该项。
        return null
      }
    }))
    if (!live.some(Boolean) && enabled.some((kind) => kind !== 'codex')) {
      const status = await forward('plugins.ccusageStatus').catch(() => undefined)
      if (isRecord(status) && status.source === 'missing') reports.ccusageMissing = true
    }
    return reports
  })

  // 一键安装与取消沿用电脑端的下载、校验和缓存链路。
  const plugins: Pick<TargetManager, 'request' | 'manageToolPlugin'> = {
    request: (id, method, params) => {
      localId(id)
      return forward(method, params)
    },
    manageToolPlugin: (id, method, params) => {
      localId(id)
      return forward(method, params, PLUGIN_TIMEOUT_MS)
    },
  }
  registerPluginMethods(router, plugins as TargetManager, options.directory)

  return router
}
