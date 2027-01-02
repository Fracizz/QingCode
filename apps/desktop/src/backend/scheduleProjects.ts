import { win32, posix } from 'node:path'
import { agentSdkSelected, COLLABORATION_AGENTS, isAgentKind } from '@qn/protocol'
import { agentRuntime } from '../shared/agentOpenConfig'
import type { Project } from '../shared/backendApi'
import { backendConfig } from './config'
import { readProjects, writeProjects } from './projectStore'
import { RouterError, type BackendRouter } from './router'
import { readAppSettings } from './settings/settingsStore'

let tail: Promise<unknown> = Promise.resolve()

// 创建任务与撤销项目信任必须有确定顺序，避免暂停后另一个请求又启用了同一项目。
export function withProjectMutation<T>(mutation: () => Promise<T>): Promise<T> {
  const next = tail.then(mutation)
  tail = next.catch(() => undefined)
  return next
}

let sharedCheck: ((userData: string, targetId: string) => Promise<boolean>) | undefined

/** 账户里还有别的电脑在用这台机器时，从本机移除项目不能停掉那边的定时任务，也不能清掉附加目录。 */
export function setSharedProjectCheck(check: typeof sharedCheck): void {
  sharedCheck = check
}

export async function isSharedProjectTarget(targetId: string): Promise<boolean> {
  return await sharedCheck?.(backendConfig.userData, targetId).catch(() => false) ?? false
}

function projectPathKey(value: string): string {
  const native = /^\/[a-z]:[\\/]/i.test(value) ? value.slice(1) : value
  if (/^[a-z]:(?:[\\/]|$)|^\\\\/i.test(native)) {
    return win32.normalize(/^[a-z]:$/i.test(native) ? native + '\\' : native).replace(/[\\/]+$/, '').toLowerCase()
  }
  return posix.normalize(value).replace(/\/+$/, '')
}

export async function pauseProjectSchedules(router: BackendRouter, project: Project): Promise<void> {
  try {
    await router.invoke('server.req', {
      targetId: project.targetId, method: 'schedule.pauseProject', params: { cwd: project.path },
    })
  } catch (error) {
    if (error instanceof RouterError) {
      if (error.code === 'method') return
      if (error.code === 'not_connected') {
        if (!project.hasSchedules) return
        throw new RouterError('not_connected', '目标未连接。请连接后再更改项目信任或移除项目，以便停用远端定时任务。')
      }
    }
    throw error
  }
}

export async function scheduleProjectMutation(
  targetId: string, method: string, params: Record<string, unknown>, forward: (params: unknown) => Promise<unknown>,
): Promise<unknown> {
  return withProjectMutation(async () => {
    const cwd = params.cwd
    if (typeof cwd !== 'string' || !cwd.trim()) throw new RouterError('invalid_params', '定时任务需要项目路径')
    const projects = await readProjects(backendConfig.userData)
    const project = projects.find((item) => item.targetId === targetId && projectPathKey(item.path) === projectPathKey(cwd))
    if (!project?.trusted) throw new RouterError('forbidden', '仅受信任的项目可以保存或运行定时任务')
    if (method !== 'schedule.upsert' && method !== 'schedule.continuation.enable') return forward(params)
    if (!isAgentKind(params.agent)) throw new RouterError('invalid_params', '请选择定时任务的 Agent')
    const settings = await readAppSettings(backendConfig.userData)
    const prefs = settings.agents[targetId]?.[params.agent]
    if (prefs?.enabled === false) throw new RouterError('forbidden', '目标中的 Agent 已停用')
    const once = typeof params.cadence === 'object' && params.cadence !== null &&
      'frequency' in params.cadence && params.cadence.frequency === 'once'
    const claudeSdk = params.agent === 'claude' && (once || method === 'schedule.continuation.enable')
    if (claudeSdk && !agentSdkSelected('claude', prefs)) {
      throw new RouterError('forbidden', '请在目标设置中选择 Claude SDK 对话后再安排发送')
    }
    const runtime = agentRuntime(params.agent, prefs?.path, prefs?.configDir)
    // 先记录项目可能有定时任务。即使连接在写入远端后断开，离线时也不会误报已停用。
    if (!project.hasSchedules) {
      await writeProjects(backendConfig.userData, projects.map((item) =>
        item.id === project.id ? { ...item, hasSchedules: true } : item))
    }
    return forward({ ...params, runtime, ...(claudeSdk && once ? { claudeSdk: true } : {}) })
  })
}

/** Lets a chat in a trusted project start other chats, limited to the Agents the user has enabled for this target. */
export async function enableCollaboration(
  targetId: string, params: Record<string, unknown>, forward: (params: unknown) => Promise<unknown>,
): Promise<unknown> {
  return withProjectMutation(async () => {
    const { cwd } = params
    const projects = await readProjects(backendConfig.userData)
    const project = typeof cwd === 'string' && cwd.trim()
      ? projects.find((item) => item.targetId === targetId && projectPathKey(item.path) === projectPathKey(cwd)) : undefined
    if (!project?.trusted) throw new RouterError('forbidden', '仅受信任项目中的对话可以发起其他对话')
    const prefs = (await readAppSettings(backendConfig.userData)).agents[targetId]
    const runtimes = Object.fromEntries(COLLABORATION_AGENTS
      .filter((agent) => prefs?.[agent]?.enabled !== false && (agent !== 'claude' || agentSdkSelected('claude', prefs?.claude)))
      .map((agent) => [agent, agentRuntime(agent, prefs?.[agent]?.path, prefs?.[agent]?.configDir)]))
    // Withdrawing trust has to reach the target, so it must not be skipped while the target is offline.
    if (!project.hasSchedules) {
      await writeProjects(backendConfig.userData, projects.map((item) =>
        item.id === project.id ? { ...item, hasSchedules: true } : item))
    }
    return forward({ ...params, runtimes })
  })
}
