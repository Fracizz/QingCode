import type { BinaryFileChunk, ProjectFileChunk } from '@qn/protocol'
import { downloadFile } from './download'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DESKTOP_LOG_MAX_BYTES, Logger } from '../../../../packages/server/src/log'
import { resolvePaths } from '../../../../packages/server/src/paths'
import { BackendDiagnostics } from './diagnostics'
import type { BackendMethod } from '../shared/backendApi'
import { backendConfig } from './config'
import { BackendRouter, RouterError, type WirePort } from './router'
import {
  createTargetId,
  removeTarget,
  upsertDirectTarget,
  upsertTarget,
  withTargetMutation,
} from './targetStore'
import { removeSecret, updateSecret } from './secretStore'
import { isDirectInput, validateDirectInput } from './directInput'
import { validateTargetInput } from './targetInput'
import { registerAccountMethods } from './registerAccount'
import { registerConfigTransferMethods } from './registerConfigTransfer'
import { registerDataMethods } from './registerData'
import { registerMobileMethods } from './registerMobile'
import { registerSettingsMethods } from './registerSettings'
import { registerTargetMethods } from './registerTargets'
import { clearImportedUsageReports } from './registerUsageReports'
import { readProjects, writeProjects } from './projectStore'
import { withProjectMutation } from './scheduleProjects'

const parent = process.parentPort
const logger = parent ? new Logger(join(resolvePaths().runDir, 'desktop.log'), DESKTOP_LOG_MAX_BYTES) : undefined
logger?.startMaintenance()
logger?.info('backend.start')
const diagnostics = logger ? new BackendDiagnostics(logger) : undefined
export const router = new BackendRouter(diagnostics)

router.register('targets.save', (params) => withTargetMutation(backendConfig.userData, async (current, write) => {
  if (isDirectInput(params)) {
    const direct = validateDirectInput(params)
    const { targets, target } = upsertDirectTarget(current, direct, `direct-${randomUUID()}`)
    const token = direct.token
    const previous = token ? await updateSecret(target.id, (saved) => ({ ...saved, token }), { replaceUnreadable: true }) : null
    try {
      await write(targets)
    } catch (error) {
      if (token) {
        await updateSecret(target.id, (saved) => {
          if (saved?.token !== token) return saved
          const { token: _attempted, ...rest } = saved
          return previous?.token ? { ...rest, token: previous.token } : rest
        }).catch(() => undefined)
      }
      throw error
    }
    return target
  }
  const input = validateTargetInput(params)
  const { targets, target } = upsertTarget(current, input, createTargetId())
  await write(targets)
  return target
}))

router.register('targets.remove', ({ id }) => {
  if (!id || id === 'local') {
    throw new RouterError('invalid_params', '不能删除本机目标')
  }
  const { userData } = backendConfig
  return withProjectMutation(() => withTargetMutation(userData, async (current, write) => {
    const projects = await readProjects(userData)
    await write(removeTarget(current, id))
    const remaining = projects.filter((project) => project.targetId !== id)
    // 目标列表已经落盘。清理失败时，projects.list 会过滤残留并重试写入。
    if (remaining.length !== projects.length) await writeProjects(userData, remaining).catch(() => undefined)
    await router.invoke('target.disconnect', { id })
    router.emit('projects.changed', { targetId: id })
    router.emit('target.removed', { id })
    // 连接删除后不应留下可解密的旧凭据。
    await removeSecret(id).catch(() => undefined)
    await clearImportedUsageReports(userData, id).catch(() => undefined)
  }))
})

const notImplemented: BackendMethod[] = [
  'target.connect',
  'target.forgetSecret',
  'projects.list',
  'projects.save',
  'projects.remove',
  'legacy.detect',
  'legacy.import',
  'target.disconnect',
  'hostKey.respond',
  'server.req',
  'codex.send',
]
// 各模块在自己的文件里注册，避免并行开发时同时改本文件。
// 账户节点的连接令牌由账户登录取得，账户服务在目标管理器之后创建。
const targetManager: ReturnType<typeof registerTargetMethods> = registerTargetMethods(router, diagnostics, {
  nodeAuth: (target) => account.nodeAuth(target),
  onEnrollRequest: (payload) => account.handleEnrollRequest(payload),
})
registerDataMethods(router)
const mobile = registerMobileMethods(router, {
  enrollPhone: (input) => account.enrollPhone(input),
  pairingsRevoked: (ids) => account.pairingsRevoked(ids),
})
registerSettingsMethods(router)
registerConfigTransferMethods(router)
const account = registerAccountMethods(router, { targets: {
  state: (id) => targetManager.getState(id),
  connectionOrigin: (id) => targetManager.connectionOrigin(id),
  connectionRoute: (id) => targetManager.connectionRoute(id),
  request: (id, method, params) => targetManager.request(id, method, params),
  requestAdmin: (id, method, params) => targetManager.requestAdmin(id, method, params),
  updateTarget: (target) => targetManager.updateTarget(target),
}, hub: mobile.hub, pairings: mobile.pairings })
router.registerNotImplemented(notImplemented)

function adaptPort(port: Electron.MessagePortMain): WirePort {
  return {
    postMessage: (message) => port.postMessage(message),
    on: (event, listener) => port.on(event, (e) => listener({ data: e.data })),
    onClose: (listener) => { port.on('close', listener) },
    start: () => port.start(),
    close: () => port.close(),
  }
}

// main 每次建通道都会发一个 port；多次重建时由 router 替换旧 port。
if (parent) {
  parent.on('message', (event) => {
    const data: unknown = event.data
    // 系统唤醒消息不带 port，须先于下面的 port 校验处理。
    if (data && typeof data === 'object' && 'type' in data && data.type === 'resume') {
      logger?.info('power.resume')
      void targetManager.checkAfterResume().catch(() => undefined)
      return
    }
    const port = event.ports[0]
    if (!port || !data || typeof data !== 'object' || !('type' in data)) return
    if (data.type === 'download' && 'targetId' in data && 'root' in data && 'path' in data &&
      'destination' in data && typeof data.destination === 'string') {
      let lastProgressAt = -Infinity
      void downloadFile(data.destination, (offset, length, version) =>
        router.invoke('server.req', {
          targetId: data.targetId, method: 'fs.project.read',
          params: { root: data.root, path: data.path, offset, length, version, binary: true },
        }) as Promise<ProjectFileChunk | BinaryFileChunk>,
        (progress) => {
          const now = Date.now()
          if (progress.written === progress.total || now - lastProgressAt >= 200) {
            port.postMessage({ progress })
            lastProgressAt = now
          }
        },
      ).then(() => port.postMessage({ ok: true }), (error: unknown) =>
        port.postMessage({ ok: false, message: error instanceof Error ? error.message : '下载失败' }),
      ).finally(() => port.close())
      return
    }
    if (data.type === 'port') router.attachPort(adaptPort(port))
  })
}
