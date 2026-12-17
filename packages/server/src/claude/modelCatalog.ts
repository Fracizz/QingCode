import { isDeepStrictEqual } from 'node:util'
import type { ModelCache } from '../agentModelCache'
import type { Json } from '../agentV2'
import { redact } from '../log'
import { staticModelList, supportedModelList } from './models'

interface ModelQuery {
  supportedModels?(): Promise<unknown[]>
}

export class ClaudeModelCatalog {
  private realModels: Json | null = null
  private modelListRequest: Promise<Json> | null = null
  private recentRequest: Promise<string[]> | null = null

  constructor(
    private readonly cache: ModelCache,
    private readonly directory: string | undefined,
    private readonly isOpen: () => boolean,
    private readonly onChange: () => void,
    private readonly log: (message: string) => void,
    /** 目标机会话记录里最近用过的模型 ID，用来补充别名表。 */
    private readonly recentModels: (directory?: string) => Promise<string[]>,
  ) {}

  /**
   * 只从用户自己已开启的 query 读真实模型表；没有活动会话时返回最近用过的模型和官方别名，
   * 绝不为列模型创建 query 或发送 prompt（R9）。真实表按配置目录缓存。
   */
  async list(query: () => ModelQuery | null): Promise<Json> {
    if (this.realModels) return this.realModels
    return this.read(query()) ?? this.fallbackModels()
  }

  private async fetchModels(read: () => Promise<unknown[]>): Promise<Json> {
    try {
      const list = supportedModelList(await read())
      if (!list) return this.realModels ?? this.fallbackModels()
      if (this.isOpen()) this.storeModels(list)
      return list
    } catch (err) {
      this.log(`claude 模型表读取失败，回退缓存或别名列表: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      return this.realModels ?? this.fallbackModels()
    }
  }

  /** 拿不到真实表时先用上次缓存的，从没取到过才给最近用过的模型和别名表。 */
  private async fallbackModels(): Promise<Json> {
    const cached = this.cache.get(this.directory)
    if (cached) return cached
    this.recentRequest ??= this.recentModels(this.directory).catch(() => []).finally(() => { this.recentRequest = null })
    const recent = await this.recentRequest
    // 读取会话文件期间可能已从 SDK 取到真实表。
    return this.realModels ?? staticModelList(recent)
  }

  /**
   * 缓存真实模型表并广播：客户端在会话开启前拿到的是别名静态表，收到后重拉 model/list，
   * 否则界面会一直停在别名列表上。
   */
  private storeModels(list: Json): void {
    const previous = this.realModels ?? this.cache.get(this.directory)
    this.realModels = list
    if (isDeepStrictEqual(previous, list)) return
    this.cache.set(this.directory, list)
    this.onChange()
  }

  read(query: ModelQuery | null): Promise<Json> | null {
    const read = query?.supportedModels
    if (!query || !read) return this.modelListRequest
    this.modelListRequest ??= this.fetchModels(read.bind(query)).finally(() => {
      this.modelListRequest = null
    })
    return this.modelListRequest
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
