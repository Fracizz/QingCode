import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { ForkSessionOptions, ForkSessionResult } from '@anthropic-ai/claude-agent-sdk'
import { agentConfigEnv } from '../agentHost'
import { redact } from '../log'

type SessionListOptions = { dir?: string; limit?: number; offset?: number; includeWorktrees?: boolean }
type MessageListOptions = { dir?: string }
type MutationOptions = { dir?: string }
type SessionRequest =
  | { method: 'list'; options?: SessionListOptions }
  | { method: 'info'; sessionId: string }
  | { method: 'messages'; sessionId: string; options?: MessageListOptions }
  | { method: 'fork'; sessionId: string; options: ForkSessionOptions }
  | { method: 'delete'; sessionId: string; options: MutationOptions }
  | { method: 'rename'; sessionId: string; title: string; options: MutationOptions }

export interface ClaudeSessionReader {
  listSessions(options?: SessionListOptions): Promise<unknown[]>
  getSessionInfo?(sessionId: string): Promise<unknown>
  getSessionMessages(sessionId: string, options?: MessageListOptions): Promise<unknown[]>
  forkSession?(sessionId: string, options: ForkSessionOptions): Promise<ForkSessionResult>
  deleteSession?(sessionId: string, options: MutationOptions): Promise<void>
  renameSession?(sessionId: string, title: string, options: MutationOptions): Promise<void>
}

export interface IsolatedClaudeSessionReader extends ClaudeSessionReader {
  /** 关掉常驻 worker；之后再读会重新启动一个。 */
  close(): void
}

/** worker 入口标记。常驻 worker 只加载一次 SDK，之后按请求 ID 应答。 */
const SERVE = 'serve'
type Call = { id: number; request: SessionRequest }
type Reply = { id: number } & ({ result: unknown } | { error: string })

/**
 * SDK 的独立历史接口读取调用方环境。复用 daemon 入口启动常驻 worker，避免改动共享环境或解析历史文件。
 * 每次请求都新建 worker 的话，仅加载 SDK 就要 150ms 以上，打开历史对话会明显变慢，因此一个配置目录只起一个。
 */
export function isolatedClaudeSessionReader(directory?: string): IsolatedClaudeSessionReader {
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  let worker: Worker | null = null
  let counter = 0

  /** 空闲的常驻 worker 不该拖住进程退出，有请求在等时才让它维持事件循环。 */
  function idle(running: Worker): void {
    if (pending.size === 0) running.unref()
    else running.ref()
  }

  function fail(failed: Worker, message: string): void {
    // 退出的不是当前 worker 时，在等的是新 worker 的请求，不能一起失败。
    if (worker !== failed) return
    worker = null
    for (const task of pending.values()) task.reject(new Error(message))
    pending.clear()
  }

  function ensure(): Worker {
    if (worker) return worker
    const created = new Worker(new URL(import.meta.url), {
      workerData: { qnClaudeHistory: SERVE },
      env: agentConfigEnv(process.env, 'CLAUDE_CONFIG_DIR', directory),
    })
    created.on('message', (reply: Reply) => {
      const task = pending.get(reply.id)
      if (!task) return
      pending.delete(reply.id)
      idle(created)
      if ('error' in reply) task.reject(new Error(reply.error))
      else task.resolve(reply.result)
    })
    created.on('error', (error: unknown) => fail(created, error instanceof Error ? error.message : String(error)))
    created.on('exit', () => fail(created, 'Claude 历史读取 worker 已退出'))
    worker = created
    idle(created)
    return created
  }

  function read<T>(request: SessionRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++counter
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      try {
        const running = ensure()
        running.postMessage({ id, request } satisfies Call)
        running.ref()
      } catch (error) {
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  return {
    listSessions: (options) => read({ method: 'list', options }),
    getSessionInfo: (sessionId) => read({ method: 'info', sessionId }),
    getSessionMessages: (sessionId, options) => read({ method: 'messages', sessionId, options }),
    forkSession: (sessionId, options) => read({ method: 'fork', sessionId, options }),
    deleteSession: (sessionId, options) => read({ method: 'delete', sessionId, options }),
    renameSession: (sessionId, title, options) => read({ method: 'rename', sessionId, title, options }),
    close: () => {
      const running = worker
      worker = null
      if (running) void running.terminate()
      for (const task of pending.values()) task.reject(new Error('Claude 历史读取已关闭'))
      pending.clear()
    },
  }
}

type HistorySdk = typeof import('@anthropic-ai/claude-agent-sdk')

async function runRequest(sdk: HistorySdk, request: SessionRequest): Promise<unknown> {
  switch (request.method) {
    case 'list':
      return await sdk.listSessions(request.options)
    case 'info':
      return await sdk.getSessionInfo(request.sessionId)
    case 'messages':
      return await sdk.getSessionMessages(request.sessionId, request.options)
    case 'fork':
      return await sdk.forkSession(request.sessionId, request.options)
    case 'delete':
      await sdk.deleteSession(request.sessionId, request.options)
      return null
    case 'rename':
      await sdk.renameSession(request.sessionId, request.title, request.options)
      return null
  }
}

export async function runClaudeHistoryWorker(): Promise<boolean> {
  const port = parentPort
  if (isMainThread || !port || workerData?.qnClaudeHistory !== SERVE) return false
  // 先开始加载 SDK，请求到达时多半已就绪。
  const sdk = import('@anthropic-ai/claude-agent-sdk')
  port.on('message', ({ id, request }: Call) => {
    void (async () => {
      try {
        port.postMessage({ id, result: await runRequest(await sdk, request) } satisfies Reply)
      } catch (error) {
        port.postMessage({ id, error: redact(error instanceof Error ? error.message : String(error)) } satisfies Reply)
      }
    })()
  })
  return true
}
