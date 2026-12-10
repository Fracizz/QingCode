import { randomUUID } from 'node:crypto'
import type { AppMetrics } from '../shared/backendApi'
import { isAppMetricsResult } from '../shared/appMetricsLogic'
import type { ParentPortLike } from './secretStore'

const METRICS_TIMEOUT_MS = 5000

export type AppMetricsReader = () => Promise<AppMetrics>

/** 经 parentPort 向 main 请求 app.getAppMetrics() 的汇总；port 缺省取 utilityProcess 的 parentPort。 */
export function createParentPortAppMetrics(port?: ParentPortLike | null): AppMetricsReader {
  const target = port ?? (process.parentPort as unknown as ParentPortLike | undefined) ?? null
  const pending = new Map<string, {
    resolve: (value: AppMetrics) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  let listening = false

  const ensureListener = (): void => {
    if (!target || listening) return
    listening = true
    target.on('message', (e) => {
      const data = e.data
      if (!isAppMetricsResult(data)) return
      const entry = pending.get(data.id)
      if (!entry) return
      pending.delete(data.id)
      clearTimeout(entry.timer)
      if (data.ok) entry.resolve(data.metrics)
      else entry.reject(new Error(data.error || '无法读取应用资源占用'))
    })
  }

  return () => new Promise<AppMetrics>((resolve, reject) => {
    if (!target) {
      reject(new Error('应用资源服务不可用（需运行在 Electron utilityProcess 中）'))
      return
    }
    ensureListener()
    const id = randomUUID()
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('应用资源服务响应超时'))
    }, METRICS_TIMEOUT_MS)
    pending.set(id, { resolve, reject, timer })
    try {
      target.postMessage({ type: 'app.metrics', id })
    } catch {
      pending.delete(id)
      clearTimeout(timer)
      reject(new Error('应用资源服务不可用'))
    }
  })
}

let shared: AppMetricsReader | null = null

// 单例避免每次请求都往 parentPort 上叠加一个监听器。
export function defaultAppMetricsReader(): AppMetricsReader {
  shared ??= createParentPortAppMetrics()
  return shared
}
