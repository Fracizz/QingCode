import { LOCAL_TARGET } from '../../shared/backendApi'
import { backendConfig } from '../config'
import { TargetManager } from '../targets'
import { withTargetMutation } from '../targetStore'
import type { BackendEmit } from '../types'
import type { AccountTargets } from './core'

/** 禁用本机工作区后，账户管理单独使用 IPC。此连接的就绪事件和请求能力只交给账户服务。 */
export function accountTargetAccess(
  workspace: TargetManager, emit: BackendEmit, onEnrollRequest: (payload: unknown) => void,
): AccountTargets {
  let internal: TargetManager | undefined
  const manager = (id: string) => id === LOCAL_TARGET.id && internal ? internal : workspace

  return {
    async connectLocal() {
      // 与开关写入串行选择连接，实际等待 daemon 启动时释放文件队列。
      const { task } = await withTargetMutation(backendConfig.userData, async (targets) => {
        if (targets.find((target) => target.kind === 'local')?.enabled === false) {
          internal ??= new TargetManager({ ...backendConfig, emit, onEnrollRequest })
        }
        return { task: manager(LOCAL_TARGET.id).connect(LOCAL_TARGET, {}) }
      })
      await task
    },
    closeInternal() {
      internal?.shutdown()
      internal = undefined
    },
    state: (id) => manager(id).getState(id),
    connectionOrigin: (id) => manager(id).connectionOrigin(id),
    connectionRoute: (id) => manager(id).connectionRoute(id),
    request: (id, method, params) => manager(id).request(id, method, params),
    requestAdmin: (id, method, params) => manager(id).requestAdmin(id, method, params),
    updateTarget: (target) => workspace.updateTarget(target),
  }
}
