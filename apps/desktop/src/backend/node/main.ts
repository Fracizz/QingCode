// `qn-server.cjs node` 的入口：只能由 daemon 拉起，配置和名单经子进程 IPC 下发。
import fs from 'node:fs'
import path from 'node:path'
import type { DaemonToGateway, GatewayToDaemon, NodeGatewayRequest } from '../../../../../packages/server/src/account/control'
import { readOrCreateToken, resolvePaths } from '../../../../../packages/server/src/paths'
import { ensureAbortSignalAny } from './abortSignal'
import { startNodeGateway } from './gateway'

/** 测试与排障用：`host:port`，只改监听地址。 */
const LISTEN_ENV = 'QN_NODE_LISTEN'

function listenOverride(): { host: string; port: number } | undefined {
  const match = /^([\d.]+):(\d{1,5})$/.exec(process.env[LISTEN_ENV] ?? '')
  return match ? { host: match[1]!, port: Number(match[2]) } : undefined
}

export async function runNodeGateway(options: { stateDir?: string; version: string }): Promise<void> {
  const send = process.send?.bind(process)
  if (!send) throw new Error('node 命令只能由 daemon 拉起')
  ensureAbortSignalAny()
  const paths = resolvePaths(options.stateDir)
  const post = (message: GatewayToDaemon): void => {
    if (process.connected) send(message, undefined, undefined, () => undefined)
  }
  const log = (level: 'info' | 'warn', message: string): void => post({ t: 'log', level, message })
  const pidFile = path.join(paths.stateDir, 'node', 'gateway.pid')

  let nextId = 1
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  let runtime: Awaited<ReturnType<typeof startNodeGateway>> | undefined
  let exiting = false
  const exit = (code: number): void => {
    if (exiting) return
    exiting = true
    const done = (): void => process.exit(code)
    setTimeout(done, 2_000).unref()
    void (runtime?.stop() ?? Promise.resolve()).then(done, done)
  }

  // 启动期间到达的名单和设置要在就绪后补上。
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = (action: () => unknown): void => {
    queue = queue.then(action).catch((error: unknown) => {
      log('warn', `节点网关处理消息失败: ${error instanceof Error ? error.message : String(error)}`) // i18n-ignore: 仅进日志
    })
  }

  process.on('message', (raw) => {
    const message = raw as DaemonToGateway
    switch (message.t) {
      case 'init':
        enqueue(async () => {
          if (runtime) return
          try {
            runtime = await startNodeGateway({
              stateDir: paths.stateDir,
              version: options.version,
              endpoint: paths.endpoint,
              token: readOrCreateToken(paths),
              config: message.config,
              statements: message.statements,
              prefs: message.prefs,
              ...(message.port ? { port: message.port } : {}),
              ...(listenOverride() ? { listen: listenOverride()! } : {}),
              request: <M extends NodeGatewayRequest['method']>(method: M, params: unknown) => new Promise<never>((resolve, reject) => {
                const id = nextId++
                pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
                post({ t: 'request', id, method, params } as GatewayToDaemon)
              }),
              state: (state) => post({ t: 'state', state }),
              log,
              closed: () => exit(0),
            })
            fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            post({ t: 'state', state: { running: false, hub: 'offline', lan: [], error: reason } })
            log('warn', `节点网关启动失败: ${reason}`) // i18n-ignore: 仅进日志
            exit(1)
          }
        })
        return
      case 'roster':
        // 撤销要尽快生效，但须排在启动之后。
        enqueue(() => runtime?.applyRoster(message.statements))
        return
      case 'prefs':
        enqueue(() => runtime?.setPrefs(message.prefs))
        return
      case 'reply': {
        const waiter = pending.get(message.id)
        if (!waiter) return
        pending.delete(message.id)
        if (message.ok) waiter.resolve(message.result)
        else waiter.reject(Object.assign(new Error(message.message), { code: message.code }))
        return
      }
      case 'stop':
        exit(0)
    }
  })
  process.on('disconnect', () => exit(0))
  process.on('SIGTERM', () => exit(0))
  process.on('SIGINT', () => exit(0))
  post({ t: 'ready' })
}
