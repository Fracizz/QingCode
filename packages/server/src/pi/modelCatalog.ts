import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { AgentRpcError } from '../agentRpcError'
import { asRecord, type Json } from '../agentV2'
import { ModelCache } from '../agentModelCache'
import { redact } from '../log'
import { piModelList } from './models'
import type { PiExecutable } from './resolve'
import { PiRpcProcess, type PiRpcOptions } from './rpc'

const EMPTY_MODELS = piModelList([], {})
const MODEL_METADATA_TIMEOUT_MS = 2_000

export class PiModelCatalog {
  private readonly modelCache: ModelCache
  private modelListRequest: Promise<Json> | null = null
  private modelProbe: PiRpcProcess | null = null
  private modelProbeRequest: Promise<Json> | null = null
  private startupModels: Json | null = null
  private modelProbeRetryAt = 0
  private generation = 0

  constructor(
    stateDir: string | undefined,
    private readonly log: (message: string) => void,
    private readonly onChange: () => void,
    private readonly createRpc?: (options: PiRpcOptions) => PiRpcProcess,
  ) {
    this.modelCache = new ModelCache(stateDir, 'pi', log)
  }

  close(): void {
    this.generation += 1
    this.modelProbe?.close()
    this.modelProbe = null
    this.modelProbeRequest = null
    this.startupModels = null
    this.modelProbeRetryAt = 0
  }

  async stopForRestart(): Promise<void> {
    await this.modelProbe?.forceClose()
  }

  async list(pi: PiExecutable | null, rpc?: PiRpcProcess): Promise<Json> {
    if (rpc) {
      const generation = this.generation
      const list = await this.read(rpc, pi?.path)
      // 正式会话暂时返回空表时，仍可从离线探测拿到目标机的模型。
      if (hasModels(list) || this.generation !== generation) return list
    }
    const cached = this.modelCache.get(pi?.path)
    if (hasModels(cached)) return cached
    if (this.startupModels) return this.startupModels
    if (this.modelProbeRequest) return this.modelProbeRequest
    if (!pi || Date.now() < this.modelProbeRetryAt) return EMPTY_MODELS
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
      if (this.modelProbe === rpc) {
        if (hasModels(list)) this.startupModels = list
        else this.modelProbeRetryAt = Date.now() + 10_000
      }
      // 同时开启的正式会话可能已经拿到包含扩展模型的完整结果。
      const cached = this.modelCache.get(pi.path)
      return hasModels(cached) ? cached : list
    }).catch((err: unknown) => {
      this.log(`pi 启动时读取模型失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      const cached = this.modelCache.get(pi.path)
      if (hasModels(cached)) return cached
      throw new AgentRpcError(-32603, '加载模型列表失败')
    }).finally(() => {
      rpc.close()
      if (this.modelProbe === rpc) {
        this.modelProbe = null
        this.modelProbeRequest = null
      }
    })
    return this.modelProbeRequest
  }

  read(rpc: PiRpcProcess, path: string | undefined, notify = false): Promise<Json> {
    // 同一时刻多个客户端请求、会话启动只发一组 RPC。
    const previous = this.modelCache.get(path)
    const visible = previous ?? this.startupModels ?? EMPTY_MODELS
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
      if (!isDeepStrictEqual(previous, list)) this.modelCache.set(path, list)
      return list
    } catch (err) {
      this.log(`pi 模型表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
    return previous ?? this.startupModels ?? EMPTY_MODELS
  }

  private async queryModels(rpc: PiRpcProcess): Promise<Json> {
    const response = await rpc.command('get_available_models')
    const models = asRecord(response.data)?.models
    if (response.success !== true || !Array.isArray(models)) {
      throw new Error('get_available_models 未返回模型列表') // i18n-ignore: 仅进日志
    }
    if (models.length === 0) return EMPTY_MODELS
    // 当前模型和推理档位只补充默认值，读不到也应保留已取到的模型。
    const state = await rpc.command('get_state', {}, MODEL_METADATA_TIMEOUT_MS)
      .then((result) => result.success === true ? asRecord(result.data) : null)
      .catch(() => null)
    if (!state?.model) return piModelList(models, {})
    const levels = await rpc.command('get_available_thinking_levels', {}, MODEL_METADATA_TIMEOUT_MS)
      .then((result) => result.success === true ? asRecord(result.data)?.levels : undefined)
      .catch(() => undefined)
    return piModelList(models, { model: state.model, thinkingLevel: state.thinkingLevel, levels })
  }
}

function hasModels(list: Json | null): list is Json & { data: [unknown, ...unknown[]] } {
  return Array.isArray(list?.data) && list.data.length > 0
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
