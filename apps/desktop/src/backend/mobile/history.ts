import { CodexRpcError, isOversizeHistoryResponse, openThreadHistory, type ClientRequestMap, type CodexRpcLike } from '@qn/codex-client'
import { isJsonRpcResponse } from '@qn/protocol'
import { RouterError, type CodexReplyRoute } from '../router'

const MAX_HISTORY_BYTES = 7 * 1024 * 1024 // 给 Android 的 8 MiB HTTP 响应上限留出余量。
/** 首页超过该大小时只取最新的一段，更早内容由手机上翻时按游标读取。 */
const FIRST_PAGE_BYTES = 512 * 1024
const ITEM_PAGE_LIMIT = 24
const FIRST_ITEM_PAGE_LIMIT = 100

export type MobileHistoryAddress = { targetId: string; agent: 'codex' | 'claude' | 'pi'; threadId: string }

type SendHistoryRequest = (
  params: { targetId: string; agent: MobileHistoryAddress['agent']; msg: unknown }, route: CodexReplyRoute,
) => Promise<unknown>

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

/** 从最新一端数起，能放进首页的条数，至少一条。 */
function rowsWithinPage(rows: readonly unknown[]): number {
  let bytes = 0
  const overflow = rows.findIndex((row) => (bytes += jsonBytes(row)) > FIRST_PAGE_BYTES)
  return overflow < 0 ? rows.length : Math.max(1, overflow)
}

export async function openMobileHistory(address: MobileHistoryAddress, send: SendHistoryRequest, signal: AbortSignal, mode: 'resume' | 'read') {
  const { targetId, agent, threadId } = address
  const current = () => !signal.aborted
  // 单轮就超过首页大小时改按条目读取。旧版 Agent 不支持条目分页时退回整轮。
  let splitTurns = true
  let itemsUnsupported = false
  let oversizeCursor: unknown
  let firstPage: ClientRequestMap['thread/turns/list']['result'] | undefined
  const oversize = () => new CodexRpcError('对话历史页超过手机响应上限', -32000, 'response_too_large')
  const call = async <M extends keyof ClientRequestMap>(method: M, params: ClientRequestMap[M]['params']) => {
    signal.throwIfAborted()
    const response = await new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      const finish = (action: () => void) => {
        signal.removeEventListener('abort', abort)
        action()
      }
      // router 给每条请求分配唯一 ID，单独消费回复，Agent 的实时事件仍走原事件流。
      void send({ targetId, agent, msg: { id: 'history', method, params } }, {
        signal,
        receive: ({ msg }) => finish(() => resolve(msg)),
      }).catch((err: unknown) => finish(() => reject(err)))
    })
    if (!isJsonRpcResponse(response)) throw new RouterError('invalid_response', '目标返回了无效的对话历史')
    if ('error' in response) throw new CodexRpcError(response.error.message, response.error.code, response.error.data)
    return response.result as ClientRequestMap[M]['result']
  }
  const readPage = async <M extends 'thread/turns/list' | 'thread/items/list'>(
    method: M, params: ClientRequestMap[M]['params'], onLargeRow?: () => never, initial?: ClientRequestMap[M]['result'],
  ) => {
    let result = initial ?? await call(method, params)
    if (onLargeRow && result.data.length && jsonBytes(result.data[0]) > FIRST_PAGE_BYTES) onLargeRow()
    const keep = rowsWithinPage(result.data)
    // 游标由 Agent 生成，缩短一页时要按新的条数重读，不能在本地截断。
    if (keep < result.data.length) result = await call(method, { ...params, limit: keep })
    if (jsonBytes(result) > MAX_HISTORY_BYTES) throw oversize()
    return result
  }
  const rpc: CodexRpcLike = {
    request: async <M extends keyof ClientRequestMap>(method: M, params: ClientRequestMap[M]['params']): Promise<ClientRequestMap[M]['result']> => {
      if (method === 'thread/read' || method === 'thread/resume') {
        const result = await call(method, params) as ClientRequestMap['thread/read' | 'thread/resume']['result']
        const included = result.qingcodeHistoryPage
        // Feed a bundled page through the same mobile byte limits and item fallback as a separate RPC.
        firstPage = included && 'result' in included ? included.result : undefined
        return (firstPage ? { ...result, qingcodeHistoryPage: undefined } : result) as ClientRequestMap[M]['result']
      }
      if (method === 'thread/turns/list') {
        const page = params as ClientRequestMap['thread/turns/list']['params']
        const initial = firstPage
        firstPage = undefined
        const cursor = page.cursor ?? null
        const splittable = splitTurns && page.itemsView === 'full'
        // 共用逻辑遇到超限会逐次减半重试，已知最新一轮放不下时直接让它转到条目分页。
        if (splittable && oversizeCursor === cursor) throw oversize()
        return await readPage('thread/turns/list', page, splittable ? () => {
          oversizeCursor = cursor
          throw oversize()
        } : undefined, initial) as ClientRequestMap[M]['result']
      }
      if (method === 'thread/items/list') {
        const page = params as ClientRequestMap['thread/items/list']['params']
        try {
          return await readPage('thread/items/list', page.limit === ITEM_PAGE_LIMIT ? { ...page, limit: FIRST_ITEM_PAGE_LIMIT } : page) as ClientRequestMap[M]['result']
        } catch (err) {
          itemsUnsupported = err instanceof CodexRpcError && !isOversizeHistoryResponse(err)
          throw err
        }
      }
      return call(method, params)
    },
  }
  const openHistory = async (historyMode: 'resume' | 'read') => {
    const open = () => openThreadHistory(rpc, threadId, historyMode, current, 'short', { includeFirstPage: true })
    try {
      return await open()
    } catch (err) {
      if (!itemsUnsupported || !splitTurns) throw err
      splitTurns = false
      return open()
    }
  }
  let result: Awaited<ReturnType<typeof openThreadHistory>>
  let resumed = mode === 'resume'
  try {
    try {
      result = await openHistory(mode)
    } catch (err) {
      if (mode === 'read' || agent !== 'codex' || signal.aborted || isOversizeHistoryResponse(err) ||
          (err instanceof RouterError && err.code === 'not_connected')) throw err
      result = await openHistory('read')
      resumed = false
    }
  } catch (err) {
    if (isOversizeHistoryResponse(err)) throw new RouterError('response_too_large', '对话历史超过手机响应上限')
    if (signal.aborted) throw new RouterError('timeout', '打开对话已取消或超时')
    throw err
  }
  const history = { ...result, resumed }
  if (jsonBytes(history) > MAX_HISTORY_BYTES) {
    throw new RouterError('response_too_large', '对话历史超过手机响应上限')
  }
  return history
}
