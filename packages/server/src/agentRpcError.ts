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
