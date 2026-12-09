import { app, type utilityProcess } from 'electron'
import { cpus } from 'node:os'
import { isAppMetricsRequest, summarizeAppMetrics, type AppMetricsResult } from '../shared/appMetricsLogic'

type BackendChild = ReturnType<typeof utilityProcess.fork>

// app.getAppMetrics() 只能在主进程调用；backend 经 parentPort 请求，主进程只回数值汇总，不含进程名与路径。
export function registerAppMetricsHandler(child: BackendChild): void {
  // Electron 的 CPU 取自上一次调用之后，第一次调用只是建立基线。
  let baseline = false
  child.on('message', (message: unknown) => {
    if (!isAppMetricsRequest(message)) return
    let result: AppMetricsResult
    try {
      const metrics = summarizeAppMetrics(app.getAppMetrics(), cpus().length, baseline)
      baseline = true
      result = { type: 'app.metrics.result', id: message.id, ok: true, metrics }
    } catch {
      result = { type: 'app.metrics.result', id: message.id, ok: false, error: '无法读取应用资源占用' }
    }
    try {
      child.postMessage(result)
    } catch {
      // 子进程已退出时无需回包。
    }
  })
}
