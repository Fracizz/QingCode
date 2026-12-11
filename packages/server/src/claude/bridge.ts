// Claude 对话在 PTY 运行，这里只保留不会启动 CLI 的元数据与状态栏额度。
import { isJsonRpcRequest } from '@qn/protocol'
import { AgentHostError, JsonRpcAgentHost, parseAgentConfigDir, type AgentHostHub, type AgentOpenOptions } from '../agentHost'
import { ModelCache } from '../agentModelCache'
import { asRecord, scalarText, type Json } from '../agentV2'
import { ArchiveStore } from '../archiveStore'
import { nativeAgentCwd } from '../workspace/paths'
import { staticModelList } from './models'
import { listClaudeThreads, sessionInfoToMeta } from './sessionHistory'
import { claudeSessionReader, type ClaudeSessionReader } from './sessionReader'
import { ClaudeStatusLine, statusLineProfile } from './statusLine'
import { buildClaudeThread } from './thread'
import { ClaudeTranscriptPaths, isClaudeSessionId } from './transcriptPath'

export const CLAUDE_CHAT_UNAVAILABLE = 'Claude 只能在终端中使用。'
const UNAVAILABLE = { code: -32021, data: 'chat_unavailable', message: CLAUDE_CHAT_UNAVAILABLE }

function metadataMethod(method: string, params: Json): boolean {
  return method === 'model/list' || method === 'thread/list' || method === 'account/read' ||
    method === 'account/rateLimits/read' || method === 'qingcode/claude/quota/read' ||
    (method === 'thread/read' && params.includeTurns === false && params.qingcodeStoragePathOnly === true)
}

export class ClaudeBridge extends JsonRpcAgentHost {
  private opened = false
  private directory?: string
  private readonly statusLines = new Map<string, ClaudeStatusLine>()
  private readonly models: ModelCache
  private readonly archives: ArchiveStore
  private readonly transcripts: ClaudeTranscriptPaths

  constructor(hub: AgentHostHub, stateDir?: string, private readonly reader = claudeSessionReader) {
    super(hub, 'Claude', 'claude')
    this.models = new ModelCache(stateDir, 'claude', (message) => hub.log(message), 2)
    this.archives = new ArchiveStore(stateDir, 'claude', (message) => hub.log(message))
    this.transcripts = new ClaudeTranscriptPaths(stateDir)
  }

  protected async openAgent(options: AgentOpenOptions): Promise<{ initialize: null }> {
    // 定时任务的对话通道无法执行 Claude，避免旧任务尝试启动结构化会话。
    if (options.requireSameConfiguration) throw new AgentHostError('chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
    this.directory = parseAgentConfigDir(options.claudeConfigDir, 'CLAUDE_CONFIG_DIR') ?? process.env.CLAUDE_CONFIG_DIR
    this.opened = true
    return { initialize: null }
  }

  override handleClientMessage(clientId: number, msg: unknown, direct = false): void {
    if (isJsonRpcRequest(msg) && !metadataMethod(msg.method, asRecord(msg.params) ?? {})) {
      this.hub.send(clientId, { t: 'codex.recv', seq: null, msg: { id: msg.id, error: UNAVAILABLE } })
      return
    }
    super.handleClientMessage(clientId, msg, direct)
  }

  protected agentStatus(): { running: boolean } { return { running: this.opened } }
  protected detachAgent(): void {}

  protected closeAgent(): void {
    this.opened = false
    for (const feed of this.statusLines.values()) feed.close()
    this.statusLines.clear()
  }

  protected sendToAgent(msg: Json): void {
    if (!isJsonRpcRequest(msg)) return
    void this.readMetadata(msg.method, asRecord(msg.params) ?? {}).then(
      (result) => this.emit({ id: msg.id, result }),
      () => this.emit({ id: msg.id, error: { code: -32000, message: '无法读取 Claude 会话信息。' } }),
    )
  }

  ingestStatusLine(directory: string, windows: unknown): void {
    this.statusLineFor(statusLineProfile(directory)).ingest(windows)
  }

  private statusLineFor(profile: string): ClaudeStatusLine {
    const existing = this.statusLines.get(profile)
    if (existing) return existing
    const feed = new ClaudeStatusLine(() => {
      if (this.opened && statusLineProfile(this.directory) === profile) {
        this.emit({ method: 'account/rateLimits/updated', params: { rateLimits: this.rateLimits(feed) } })
      }
    })
    this.statusLines.set(profile, feed)
    return feed
  }

  private rateLimits(feed: ClaudeStatusLine): Json {
    const { primary, secondary } = feed.snapshot()
    const observedAt = Math.max(primary?.at ?? 0, secondary?.at ?? 0)
    return {
      limitId: observedAt ? 'claude-statusline' : null,
      limitName: observedAt ? 'Claude CLI 状态栏' : null,
      normalModelSlug: null,
      primary: primary?.window ?? null,
      secondary: secondary?.window ?? null,
      credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null,
      ...(observedAt ? { observedAt } : {}),
    }
  }

  private async readMetadata(method: string, params: Json): Promise<unknown> {
    const directory = this.directory
    switch (method) {
      case 'account/read':
        return { account: null }
      case 'model/list':
        return this.models.get(directory) ?? staticModelList()
      case 'thread/list':
        return listClaudeThreads(params, this.reader(directory), this.archives)
      case 'thread/read':
        return this.readStoragePath(params, directory, this.reader(directory))
      default: {
        const rateLimits = this.rateLimits(this.statusLineFor(statusLineProfile(directory)))
        return {
          ordinaryUsageAllowed: null, rateLimits, rateLimitsByLimitId: { claude: rateLimits },
          rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null,
        }
      }
    }
  }

  private async readStoragePath(params: Json, directory: string | undefined, reader: ClaudeSessionReader): Promise<Json> {
    const id = scalarText(params.threadId)
    if (!isClaudeSessionId(id)) throw new Error('无效的 Claude 会话 id')
    const info = await reader.getSessionInfo(id)
    if (!info) throw new Error('未找到 Claude 会话')
    const cwd = typeof params.cwd === 'string' ? nativeAgentCwd(params.cwd) : process.cwd()
    const meta = sessionInfoToMeta(info, cwd)
    return { thread: { ...buildClaudeThread(meta), path: await this.transcripts.resolve(id, directory) } }
  }
}
