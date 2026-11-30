/** Agent 适配器向客户端返回的 JSON-RPC 错误。 */
export class AgentRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'AgentRpcError'
  }
}
export const SCHEDULE_THREAD_BUSY = -32020
export const SCHEDULE_THREAD_BUSY_MESSAGE = '该对话正在运行定时任务或其他轮次'
