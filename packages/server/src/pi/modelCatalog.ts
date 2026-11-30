import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { asRecord, type Json } from '../agentV2'
import { ModelCache } from '../agentModelCache'
import { redact } from '../log'
import { piModelList } from './models'
import type { PiExecutable } from './resolve'
import { PiRpcProcess, type PiRpcOptions } from './rpc'

export class PiModelCatalog {
  private readonly modelCache: ModelCache
  private modelListRequest: Promise<Json> | null = null
  private modelProbe: PiRpcProcess | null = null
  private modelProbeRequest: Promise<Json> | null = null
  private startupModels: Json | null = null
  private modelProbeRetryAt = 0

  constructor(
    stateDir: string | undefined,
    private readonly log: (message: string) => void,
    private readonly onChange: () => void,
    private readonly createRpc?: (options: PiRpcOptions) => PiRpcProcess,
  ) {
    this.modelCache = new ModelCache(stateDir, 'pi', log)
  }

  close(): void {
    this.modelProbe?.close()
    this.modelProbe = null
    this.modelProbeRequest = null
    this.startupModels = null
    this.modelProbeRetryAt = 0
  }

  async stopForRestart(): Promise<void> {
    await this.modelProbe?.forceClose()
  }

  list(pi: PiExecutable | null, rpc?: PiRpcProcess): Promise<Json> {
    if (rpc) return this.read(rpc, pi?.path)
    const cached = this.modelCache.get(pi?.path)
    if (cached && !isDeepStrictEqual(cached, piModelList([], {}))) return Promise.resolve(cached)
    if (this.startupModels) return Promise.resolve(this.startupModels)
    if (this.modelProbeRequest) return this.modelProbeRequest
    if (!pi || Date.now() < this.modelProbeRetryAt) return Promise.resolve(piModelList([], {}))
    return this.prepareModels(pi)
  }

  private prepareModels(pi: PiExecutable): Promise<Json> {
    const options: PiRpcOptions = {
      command: { command: pi.command, args: pi.args, shell: pi.shell },
      cwd: homedir(),
      // 启动时只读本机模型元数据，避免载入扩展、运行工具或连接服务。
      extraArgs: ['--no-session', '--no-tools', '--no-extensions', '--offline'],
      commandTimeoutMs: 10_000,
      log: (message) => this.log(message),
    }
    const rpc = this.createRpc?.(options) ?? new PiRpcProcess(options)
    this.modelProbe = rpc
    this.modelProbeRequest = Promise.resolve().then(async () => {
      rpc.start()
      const list = await this.queryModels(rpc)
      const data = asRecord(list)?.data
      if (this.modelProbe === rpc && Array.isArray(data) && data.length > 0) this.startupModels = list
      // 同时开启的正式会话可能已经拿到包含扩展模型的完整结果。
      const cached = this.modelCache.get(pi.path)
      return cached && !isDeepStrictEqual(cached, piModelList([], {})) ? cached : list ?? piModelList([], {})
    }).catch((err: unknown) => {
      this.log(`pi 启动时读取模型失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      return this.modelCache.get(pi.path) ?? piModelList([], {})
    }).finally(() => {
      rpc.close()
      if (this.modelProbe === rpc) {
        this.modelProbe = null
        this.modelProbeRequest = null
        this.modelProbeRetryAt = Date.now() + 10_000
      }
    })
    return this.modelProbeRequest
  }

  read(rpc: PiRpcProcess, path: string | undefined, notify = false): Promise<Json> {
    // 同一时刻多个客户端请求、会话启动只发一组 RPC。
    const previous = this.modelCache.get(path)
    const visible = previous ?? this.startupModels ?? piModelList([], {})
    this.modelListRequest ??= this.fetchModelList(rpc, path, previous).finally(() => {
      this.modelListRequest = null
    })
    const task = this.modelListRequest
    if (notify) void task.then((list) => {
      if (!isDeepStrictEqual(visible, list)) this.onChange()
    })
    return task
  }

  private async fetchModelList(rpc: PiRpcProcess, path: string | undefined, previous: Json | null): Promise<Json> {
    try {
      const list = await this.queryModels(rpc)
      if (list) {
        if (!isDeepStrictEqual(previous, list)) this.modelCache.set(path, list)
        return list
      }
    } catch (err) {
      this.log(`pi 模型表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
    return previous ?? this.startupModels ?? piModelList([], {})
  }

  private async queryModels(rpc: PiRpcProcess): Promise<Json | null> {
    const response = await rpc.command('get_available_models')
    const models = asRecord(response.data)?.models
    if (response.success !== true || !Array.isArray(models)) return null
    if (models.length === 0) return piModelList([], {})
    const state = asRecord((await rpc.command('get_state')).data) ?? {}
    const levels = await rpc.command('get_available_thinking_levels')
      .then((result) => asRecord(result.data)?.levels)
      .catch(() => undefined)
    return piModelList(models, { model: state.model, thinkingLevel: state.thinkingLevel, levels })
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
