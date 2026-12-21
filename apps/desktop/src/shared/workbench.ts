/** 浏览器工作台的地址与线上格式，网关和网页共用。 */
export const WORKBENCH_PATH = '/web/workbench/'
export const WORKBENCH_HEARTBEAT_MS = 20_000
/** 单个附件最多 10 MiB，编码为 base64 后仍要放得下。 */
export const WORKBENCH_MAX_BODY_BYTES = 24 * 1024 * 1024

/** 下行每行一帧：首行带会话 ID，之后是带序号的消息，空对象是心跳。 */
export type WorkbenchFrame = { session?: string; seq?: number; message?: unknown }

/** 上行一批请求。batch 从 1 递增，received 是网页已处理的最后一条下行序号。 */
export type WorkbenchBatch = { session: string; batch: number; received: number; messages: unknown[] }

/** ready 可以打开；insecure 表示已授权但当前地址没有加密；denied 表示尚未在电脑上授权。 */
export type WorkbenchAccess = 'ready' | 'insecure' | 'denied'

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function isWorkbenchBatch(value: unknown): value is WorkbenchBatch {
  if (typeof value !== 'object' || value === null) return false
  const { session, batch, received, messages } = value as Partial<WorkbenchBatch>
  return typeof session === 'string' && count(batch) && batch > 0 && count(received) && Array.isArray(messages)
}
