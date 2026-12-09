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
const LIVE_MODEL_MAX_AGE_MS = 15_000

type LiveModelRead = {
  path: string | undefined
  notify: boolean
  pending?: Promise<Json>
  reading?: { list: Json; expiresAt: number }
}

type ModelQuery = { list: Json; complete: boolean }

export class PiModelCatalog {
  private readonly modelCache: ModelCache
  private liveReads = new WeakMap<PiRpcProcess, LiveModelRead>()
  private liveSequence = 0
  private readonly publishedSequence = new Map<string | undefined, number>()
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
    this.liveReads = new WeakMap()
    this.publishedSequence.clear()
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

  /** 用户手动刷新且没有可重启的会话：绕过缓存重新离线读取，结果写回缓存并通知前端。 */
  async refresh(pi: PiExecutable | null): Promise<Json> {
    if (!pi) return this.list(pi)
    await this.modelProbeRequest?.catch(() => undefined)
    this.modelProbeRetryAt = 0
    return this.prepareModels(pi, true)
  }

  private prepareModels(pi: PiExecutable, fresh = false): Promise<Json> {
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
      const { list } = await this.queryModels(rpc)
      if (this.modelProbe === rpc) {
        if (hasModels(list)) this.startupModels = list
        else this.modelProbeRetryAt = Date.now() + 10_000
      }
      if (fresh && hasModels(list)) {
        const cached = this.modelCache.get(pi.path)
        if (!isDeepStrictEqual(cached, list)) {
          this.modelCache.set(pi.path, list)
          this.onChange()
        }
        return list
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
    // 模型和默认强度可能由当前进程的扩展提供，只合并同一个进程的读取。
    const previous = this.liveReads.get(rpc)
    if (previous && previous.path === path) {
      if (previous.pending) {
        previous.notify ||= notify
        return previous.pending
      }
      if (!notify && previous.reading && previous.reading.expiresAt > Date.now()) {
        return Promise.resolve(previous.reading.list)
      }
    }
    const current: LiveModelRead = { path, notify }
    this.liveReads.set(rpc, current)
    current.pending = this.fetchModelList(rpc, current, ++this.liveSequence).finally(() => { delete current.pending })
    return current.pending
  }

  invalidate(rpc: PiRpcProcess): void {
    this.liveReads.delete(rpc)
  }

  private async fetchModelList(rpc: PiRpcProcess, read: LiveModelRead, sequence: number): Promise<Json> {
    const { path } = read
    try {
      const { list, complete } = await this.queryModels(rpc)
      // 活动会话偶尔返回空表，留给 list() 回退到上次有效的结果或离线探测。
      if (this.liveReads.get(rpc) !== read || !hasModels(list)) return list
      if (complete) read.reading = { list, expiresAt: Date.now() + LIVE_MODEL_MAX_AGE_MS }
      // 不同进程的读取各自返回结果，但迟到的旧结果不能覆盖已发布的模型表。
      if ((this.publishedSequence.get(path) ?? 0) < sequence) {
        this.publishedSequence.set(path, sequence)
        const cached = this.modelCache.get(path)
        if (!isDeepStrictEqual(cached, list)) this.modelCache.set(path, list)
        if (read.notify && !isDeepStrictEqual(cached ?? this.startupModels ?? EMPTY_MODELS, list)) this.onChange()
      }
      return list
    } catch (err) {
      this.log(`pi 模型表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
    return this.modelCache.get(path) ?? this.startupModels ?? EMPTY_MODELS
  }

  private async queryModels(rpc: PiRpcProcess): Promise<ModelQuery> {
    const response = await rpc.command('get_available_models')
    const models = asRecord(response.data)?.models
    if (response.success !== true || !Array.isArray(models)) {
      throw new Error('get_available_models 未返回模型列表') // i18n-ignore: 仅进日志
    }
    if (models.length === 0) return { list: EMPTY_MODELS, complete: false }
    // 当前模型和推理档位只补充默认值，读不到也应保留已取到的模型。
    const state = await rpc.command('get_state', {}, MODEL_METADATA_TIMEOUT_MS)
      .then((result) => result.success === true ? asRecord(result.data) : null)
      .catch(() => null)
    if (!state?.model) return { list: piModelList(models, {}), complete: false }
    const levels = await rpc.command('get_available_thinking_levels', {}, MODEL_METADATA_TIMEOUT_MS)
      .then((result) => result.success === true ? asRecord(result.data)?.levels : undefined)
      .catch(() => undefined)
    return {
      list: piModelList(models, { model: state.model, thinkingLevel: state.thinkingLevel, levels }),
      complete: Array.isArray(levels),
    }
  }
}

function hasModels(list: Json | null): list is Json & { data: [unknown, ...unknown[]] } {
  return Array.isArray(list?.data) && list.data.length > 0
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
