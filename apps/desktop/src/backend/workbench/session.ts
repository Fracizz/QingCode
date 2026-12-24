import type { BackendEvent, BackendEvents, BackendMethod, BackendParams, BackendResult } from '../../shared/backendApi'
import { registerDataMethods } from '../registerData'
import { registerTargetMethods } from '../registerTargets'
import { BackendRouter, RouterError, type WirePort } from '../router'

/** 在会话自己的目标连接上执行。daemon 按连接区分终端订阅和对话事件，与再开一台电脑相同。 */
const SESSION_METHODS: ReadonlySet<BackendMethod> = new Set<BackendMethod>([
  'targets.list', 'target.connect', 'target.disconnect', 'target.forceUpdate', 'target.installNode', 'target.cancelNodeInstall',
  'target.test', 'target.testDirect', 'target.forgetSecret', 'ssh.localHosts', 'hostKey.respond', 'server.req', 'codex.send', 'mobile.agentAuth',
  'projects.list', 'projects.save', 'projects.remove', 'projects.importGroup', 'projects.scanSources', 'projects.addLocal',
  'plugins.list', 'plugins.ccusageList', 'plugins.forget', 'plugins.status', 'plugins.install', 'plugins.installCcusage',
  'plugins.cancelInstall', 'plugins.remove',
  'usageReports.list', 'usageReports.read', 'usageReports.import', 'usageReports.remove',
])

/** 改写共用配置或读取电脑进程信息，交给桌面窗口所用的同一份实现。 */
const SHARED_METHODS: readonly BackendMethod[] = [
  'targets.save', 'targets.remove', 'target.setEnabled', 'target.setAutoConnectOnStartup', 'target.enableDirect', 'target.disableDirect',
  'settings.get', 'settings.save', 'app.info', 'app.metrics',
]

/** 配置变更对所有窗口可见。目标状态、对话和终端事件只属于各自的连接。 */
const SHARED_EVENTS: ReadonlySet<string> = new Set<BackendEvent>([
  'projects.changed', 'settings.access', 'settings.defaultAgents', 'target.enabled', 'target.removed',
])

export type WorkbenchSession = {
  attach(port: WirePort): void
  dispose(): void
}

type Manager = { disconnect(id: string): void; shutdown(): void }

/**
 * 浏览器工作台的后端会话。远程访问、配置导入导出、旧版导入和内置浏览器不在上面两组里，一律拒绝，
 * 网页因此不能给自己或其他设备授权，也读不到配对密码和导出的配置。
 */
export function createWorkbenchSession(
  main: BackendRouter,
  register: (router: BackendRouter) => Manager = (router) => {
    const manager = registerTargetMethods(router)
    registerDataMethods(router)
    return manager
  },
): WorkbenchSession {
  const router = new BackendRouter(undefined, (method) => {
    if (!SESSION_METHODS.has(method as BackendMethod) && !SHARED_METHODS.includes(method as BackendMethod)) {
      throw new RouterError('forbidden', '请在电脑上的 QingCode 中使用此功能')
    }
  })
  const manager = register(router)
  for (const method of SHARED_METHODS) {
    router.register(method, (params: BackendParams<typeof method>) => main.invoke(method, params) as Promise<BackendResult<typeof method>>)
  }

  // 从主路由转来的事件不再转回去，避免在多个网页会话之间循环。
  let relaying = false
  const relay = (send: () => void) => {
    if (relaying) return
    relaying = true
    try { send() } finally { relaying = false }
  }
  const stopSession = router.onEmit((name, payload) => {
    if (SHARED_EVENTS.has(name)) relay(() => main.emit(name as BackendEvent, payload as BackendEvents[BackendEvent]))
  })
  const stopMain = main.onEmit((name, payload) => {
    if (!SHARED_EVENTS.has(name)) return
    // 目标被删除或停用时，这条会话自己的连接也要断开。
    if (name === 'target.removed') manager.disconnect((payload as BackendEvents['target.removed']).id)
    if (name === 'target.enabled') {
      const { id, enabled } = payload as BackendEvents['target.enabled']
      if (!enabled) manager.disconnect(id)
    }
    relay(() => router.emit(name as BackendEvent, payload as BackendEvents[BackendEvent]))
  })

  return {
    attach: (port) => router.attachPort(port),
    dispose: () => {
      stopMain()
      stopSession()
      manager.shutdown()
    },
  }
}
