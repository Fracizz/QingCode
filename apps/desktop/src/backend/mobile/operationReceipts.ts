import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isJsonRpcResponse, type JsonRpcResponse, type MobileOperationReceipt } from '@qn/protocol'
import { RouterError } from '../router'
import { isRecord } from './gatewayPolicy'

const RECEIPT_AGE_MS = 30 * 24 * 60 * 60 * 1000
const SHA256 = /^[0-9a-f]{64}$/

type OperationRecord = {
  request: string
  scope: string
  savedAt: number
} & ({ state: 'dispatching' | 'unknown' } | { state: 'confirmed'; reply: JsonRpcResponse })

type Pending = { request: string; result: Promise<JsonRpcResponse> }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
}

export function mobileOperationKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

export function operationId(value: unknown): string {
  if (typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) return value
  throw new RouterError('invalid_params', '待发操作 ID 无效')
}

const storageError = () => new RouterError('operation_storage_unavailable', '暂时无法核对待发操作回执，请联网后重试')
const unknownError = () => new RouterError('operation_unknown', '待发操作结果未确认，请检查原对话')
const conflictError = () => new RouterError('operation_conflict', '此待发操作 ID 已关联其他内容')

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

function parseRecord(text: string): OperationRecord {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value) || typeof value.request !== 'string' || !SHA256.test(value.request) ||
      typeof value.scope !== 'string' || !SHA256.test(value.scope) || typeof value.savedAt !== 'number' ||
      !Number.isFinite(value.savedAt)) throw storageError()
  const { request, scope, savedAt, state, reply } = value
  if (state === 'dispatching' || state === 'unknown') return { request, scope, savedAt, state }
  if (state === 'confirmed' && isJsonRpcResponse(reply)) return { request, scope, savedAt, state, reply }
  throw storageError()
}

async function writeExclusive(file: string, record: OperationRecord): Promise<void> {
  const handle = await open(file, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(record), 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 每个配对设备的操作在转发给 Agent 前独占写入。重启后的派发中记录也保留占位。 */
export class MobileOperationReceipts {
  private readonly pending = new Map<string, Pending>()

  constructor(private readonly directory: string, private readonly now = Date.now) {}

  async get(deviceId: string, id: string): Promise<MobileOperationReceipt> {
    const file = this.file(deviceId, id)
    if (this.pending.has(file)) return { state: 'pending' }
    const record = await this.read(file)
    if (!record) return { state: 'missing' }
    if (record.state === 'confirmed' && this.now() - record.savedAt < RECEIPT_AGE_MS) {
      return { state: 'confirmed', reply: record.reply }
    }
    // 回执过期后仍保留该 ID 的占位，避免过期请求触发第二次派发。
    if (record.state === 'confirmed') await this.replace(file, { ...record, state: 'unknown' })
    return { state: 'unknown' }
  }

  async getCreation(deviceId: string, id: string, scope: string, threadId: string): Promise<void> {
    const record = await this.read(this.file(deviceId, id))
    if (record?.scope !== scope || record.state !== 'confirmed' || !('result' in record.reply) ||
        this.now() - record.savedAt >= RECEIPT_AGE_MS ||
        !isRecord(record.reply.result) || !isRecord(record.reply.result.thread) || record.reply.result.thread.id !== threadId) {
      throw new RouterError('operation_conflict', '待发消息与已创建的对话或当前项目不一致')
    }
  }

  run<T>(deviceId: string, id: string, request: string,
    prepare: () => Promise<{ scope: string; params: T }>, dispatch: (params: T) => Promise<JsonRpcResponse>): Promise<JsonRpcResponse> {
    const file = this.file(deviceId, id)
    const pending = this.pending.get(file)
    if (pending) return pending.request === request ? pending.result : Promise.reject(conflictError())
    const result = this.execute(file, request, prepare, dispatch).finally(() => this.pending.delete(file))
    this.pending.set(file, { request, result })
    return result
  }

  private async execute<T>(file: string, request: string,
    prepare: () => Promise<{ scope: string; params: T }>, dispatch: (params: T) => Promise<JsonRpcResponse>): Promise<JsonRpcResponse> {
    const previous = await this.read(file)
    if (previous) return this.repeat(previous, request)
    const { scope, params } = await prepare()
    const record = { request, scope, savedAt: this.now() }
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeExclusive(file, { ...record, state: 'dispatching' })
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') {
        const claimed = await this.read(file)
        if (claimed) return this.repeat(claimed, request)
      }
      throw storageError()
    }
    let reply: JsonRpcResponse
    try {
      reply = await dispatch(params)
    } catch (error) {
      // 这些错误由网关或桌面连接在写入 Agent 通道之前发出，可安全恢复为未派发。
      if (error instanceof RouterError && ['not_connected', 'closed', 'operation_revoked'].includes(error.code)) {
        await rm(file).catch(() => { throw storageError() })
        throw error
      }
      // 回包超时或 router 异常时，操作可能已在目标上执行。磁盘上的派发记录足以禁止重发。
      throw unknownError()
    }
    await this.replace(file, { ...record, savedAt: this.now(), state: 'confirmed', reply })
    return reply
  }

  private repeat(record: OperationRecord, request: string): JsonRpcResponse {
    if (record.request !== request) throw conflictError()
    if (record.state === 'confirmed' && this.now() - record.savedAt < RECEIPT_AGE_MS) return record.reply
    throw unknownError()
  }

  private file(deviceId: string, id: string): string {
    return join(this.directory, mobileOperationKey(deviceId), `${operationId(id)}.json`)
  }

  private async read(file: string): Promise<OperationRecord | undefined> {
    try {
      return parseRecord(await readFile(file, 'utf8'))
    } catch (error) {
      if (isMissing(error)) return undefined
      throw storageError()
    }
  }

  private async replace(file: string, record: OperationRecord): Promise<void> {
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      await writeExclusive(tmp, record.state === 'unknown' ? {
        request: record.request, scope: record.scope, savedAt: record.savedAt, state: 'unknown',
      } : record)
      await rename(tmp, file)
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw storageError()
    }
  }
}
