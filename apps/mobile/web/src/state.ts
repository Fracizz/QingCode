// 手机端状态纯逻辑：未知 JSON 的归一化、事件折叠、注释拼接。无 DOM / 网络依赖。
import { ELICITATION_METHOD, approvalResponse, chatUnavailableMessage, describeThreadError, isChatUnavailableError, isTargetState, stripUserAttachmentNotes, threadActivityFromStatus, withoutLeadingImages, type ApprovalDecision, type ApprovalView, type TargetListState, type ThreadActivity, type UserInput, getLocale, t, translateMessage } from '@qn/codex-client'
import { withoutAgentToolGuide } from '../../../../packages/protocol/src/projectBridge'
import { formatAddress, isValidHost, normalizeFingerprint, parseLanEndpoint, parsePort } from './link'
import type { AgentKind, Connection, Project, SshAuth, Target, TargetState, TargetStateEvent } from './types'

type JsonRecord = Record<string, unknown>
export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback

const number = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

export const HOST_KEY_HINT = t('请在电脑上确认主机指纹')

export type ThreadSummary = {
  id: string
  title: string
  preview: string
  cwd: string
  updatedAt: number
  /** 创建时间（毫秒）；列表按它固定排序，不随会话活动跳动。旧缓存没有此字段时退回 updatedAt。 */
  createdAt?: number
  activity?: ThreadActivity
  /** 会话所属 Agent；打开会话时必须用它对应的会话通道。 */
  agent: AgentKind
  /** 分支来源会话 ID：Codex 由 thread/list 的 forkedFromId 给出。 */
  forkedFrom?: string
}

export type Annotation = { id: string; quote: string; comment: string }
export type ChatDraft = { text: string; annotations: Annotation[] }
export type SavedChat = { targetId: string; projectId: string | null; agent: AgentKind; threadId: string }
export type RepairReason = 'fingerprint' | 'unauthorized'
export type MobileApprovalDecision = ApprovalDecision | 'cancel'

export function draftKey(
  desktopId: string, targetId: string, projectId: string | null, agent: AgentKind, threadId: string | null,
  fingerprint: string | null = null,
): string {
  return JSON.stringify([desktopId, targetId, projectId, agent, threadId, fingerprint])
}

export function parseStoredRecord(raw: string | null): JsonRecord {
  try {
    const value: unknown = raw === null ? null : JSON.parse(raw)
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

export function parseDrafts(raw: string | null): Record<string, ChatDraft> {
  const drafts: Record<string, ChatDraft> = Object.create(null)
  for (const [key, value] of Object.entries(parseStoredRecord(raw))) {
    if (!isRecord(value) || typeof value.text !== 'string' || !Array.isArray(value.annotations)) continue
    const annotations = value.annotations.filter((item): item is Annotation => isRecord(item)
      && typeof item.id === 'string' && typeof item.quote === 'string' && typeof item.comment === 'string')
    drafts[key] = { text: value.text, annotations }
  }
  return drafts
}

export function parseSavedChats(raw: string | null): Record<string, SavedChat> {
  const chats: Record<string, SavedChat> = Object.create(null)
  for (const [key, entry] of Object.entries(parseStoredRecord(raw))) {
    if (!isRecord(entry)) continue
    const { targetId, projectId, threadId, agent } = entry
    if (typeof targetId !== 'string' || !targetId || (projectId !== null && (typeof projectId !== 'string' || !projectId))
      || typeof threadId !== 'string' || !threadId || (agent !== 'codex' && agent !== 'claude' && agent !== 'pi')) continue
    chats[key] = { targetId, projectId, threadId, agent }
  }
  return chats
}

export function connectionRepairReason(err: unknown): RepairReason | null {
  const code = errorCode(err)
  const message = friendlyError(err, '')
  if (code === 'fingerprint' || /地址指向了另一台电脑|证书指纹不匹配/.test(message)) return 'fingerprint'
  if (code === 'unauthorized' || /设备未配对|令牌已失效|设备已被撤销/.test(message)) return 'unauthorized'
  return null
}

export function availableApprovalDecisions(approval: ApprovalView, agent: AgentKind): MobileApprovalDecision[] {
  if (agent === 'pi') return []
  const raw = isRecord(approval.raw) ? approval.raw : null
  const params = isRecord(raw?.params) ? raw.params : null
  const supplied = params?.availableDecisions
  const withSession: MobileApprovalDecision[] = ['accept', 'acceptForSession', 'decline']
  let decisions: MobileApprovalDecision[]
  switch (approval.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'execCommandApproval':
    case 'applyPatchApproval':
      decisions = [...withSession, 'cancel']
      break
    case 'item/permissions/requestApproval':
      decisions = withSession
      break
    case ELICITATION_METHOD:
      decisions = approval.decisions?.includes('accept') ? ['accept', 'decline', 'cancel'] : ['decline', 'cancel']
      break
    default:
      return []
  }
  const available = Array.isArray(supplied) ? decisions.filter((item) => supplied.includes(item)) : decisions
  return available.some((item) => item === 'decline' || item === 'cancel') ? available : []
}

export function mobileApprovalReply(approval: ApprovalView, decision: MobileApprovalDecision): unknown {
  if (decision !== 'cancel') return approvalResponse(approval, decision)
  if (approval.method === ELICITATION_METHOD) return { action: 'cancel', content: null, _meta: null }
  const legacy = approval.method === 'execCommandApproval' || approval.method === 'applyPatchApproval'
  return { decision: legacy ? 'abort' : 'cancel' }
}

export function buildMobileTurnInput(agent: AgentKind, text: string, attachments: readonly UserInput[]): UserInput[] {
  const skills: UserInput[] = []
  const extras: UserInput[] = []
  const fileLines: string[] = []
  for (const item of attachments) {
    // 技能放在正文之前，与电脑版顺序一致；Claude / pi 的桥据此把它们拼成 /name 前缀。
    if (item.type === 'skill') skills.push(item)
    else if (agent === 'codex' && item.type === 'mention' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(item.path)) {
      fileLines.push(`- ${item.name || item.path}: ${item.path}`)
    } else {
      extras.push(item)
    }
  }
  const body = fileLines.length
    // i18n-ignore: 发给模型的提示词
    ? [text, ['附件文件（请按需读取）：', ...fileLines].join('\n')].filter(Boolean).join('\n\n')
    : text
  return [...skills, ...(body ? [{ type: 'text', text: body, text_elements: [] } satisfies UserInput] : []), ...extras]
}

export function toTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value < 1e12 ? value * 1000 : value
}

function parseAuth(value: unknown): SshAuth {
  const record = isRecord(value) ? value : null
  if (record?.kind === 'key') return { kind: 'key', keyPath: text(record.keyPath) }
  if (record?.kind === 'password') return { kind: 'password' }
  return { kind: 'agent' }
}

export function parseTargets(value: unknown): Array<Target & TargetListState> {
  const data = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : []
  const targets: Array<Target & TargetListState> = []
  for (const entry of data) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    if (!id) continue
    const name = text(entry.name) || id
    const status = isTargetState(entry.connectionState) ? { connectionState: entry.connectionState } : {}
    const enabled = typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}
    if (entry.kind === 'local' || id === 'local') {
      // 本机目标名是电脑端常量；其他目标名由用户填写，原样显示。
      targets.push({ id: 'local', kind: 'local', name: translateMessage(name), ...status, ...enabled })
      continue
    }
    if (entry.kind === 'direct') {
      const host = text(entry.host)
      const port = number(entry.port, 0)
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) targets.push({ id, kind: 'direct', name, host, port, ...status, ...enabled })
      continue
    }
    if (entry.kind !== 'ssh') continue
    targets.push({
      id,
      kind: 'ssh',
      name,
      host: text(entry.host),
      port: number(entry.port, 22),
      username: text(entry.username),
      auth: parseAuth(entry.auth),
      ...status,
      ...enabled,
      ...(typeof entry.hasSavedSecret === 'boolean' ? { hasSavedSecret: entry.hasSavedSecret } : {}),
    })
  }
  // targets.list 约定本机在首位；排序时不改变同类的相对顺序。
  return targets.sort((a, b) => (a.kind === 'local' ? -1 : b.kind === 'local' ? 1 : 0))
}

export function parseProjects(value: unknown): Project[] {
  const data = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.projects)
      ? value.projects
      : []
  const projects: Project[] = []
  for (const entry of data) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    const path = text(entry.path)
    if (!id || !path) continue
    projects.push({
      id,
      targetId: text(entry.targetId),
      name: text(entry.name) || path.split(/[\\/]/).filter(Boolean).pop() || path,
      path,
      lastOpenedAt: toTimestamp(entry.lastOpenedAt),
      ...(typeof entry.trusted === 'boolean' ? { trusted: entry.trusted } : {}),
    })
  }
  return projects
}

export function projectsForTarget(projects: readonly Project[], targetId: string | null): Project[] {
  if (!targetId) return []
  return projects
    .filter((project) => project.targetId === targetId)
    .slice()
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
}

export function applyTargetState(
  states: Record<string, TargetStateEvent>,
  payload: unknown,
): Record<string, TargetStateEvent> {
  if (!isRecord(payload)) return states
  const id = text(payload.id)
  const state = payload.state
  if (!id || !isTargetState(state)) return states
  const detail = text(payload.detail)
  const event: TargetStateEvent = { id, state, ...(detail ? { detail } : {}) }
  return { ...states, [id]: event }
}

export function targetStatus(states: Record<string, TargetStateEvent>, id: string): TargetState {
  return states[id]?.state ?? 'idle'
}

export function parseConnections(raw: string | null): Connection[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  const data = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.connections)
      ? parsed.connections
      : []
  const connections: Connection[] = []
  for (const entry of data) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    const token = text(entry.token)
    const fp = normalizeFingerprint(entry.fp)
    const host = text(entry.host)
    const port = parsePort(entry.port)
    const accountNode = text(entry.accountNode)
    const linkedNode = text(entry.linkedNode)
    if (!id || (!token && !accountNode) || !fp || !isValidHost(host) || port === null) continue
    const lan = parseLanEndpoint(entry.lan)
    connections.push({
      id,
      name: text(entry.name) || host,
      host,
      port,
      fp,
      token,
      desktopName: text(entry.desktopName),
      createdAt: number(entry.createdAt, 0),
      ...(text(entry.pairingId) ? { pairingId: text(entry.pairingId) } : {}),
      ...(lan ? { lan: formatAddress(lan.host, lan.port) } : {}),
      ...(accountNode ? { accountNode } : linkedNode ? { linkedNode } : {}),
    })
  }
  return connections
}

export function serializeConnections(connections: readonly Connection[]): string {
  return JSON.stringify(connections)
}

export function makeId(): string {
  const cryptoObject = globalThis.crypto
  if (typeof cryptoObject?.randomUUID === 'function') return cryptoObject.randomUUID()
  // Android WebView 和非安全源仍可用 getRandomValues 生成 Claude SDK 接受的 UUID。
  if (typeof cryptoObject?.getRandomValues === 'function') {
    const bytes = cryptoObject.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function friendlyError(err: unknown, fallback: string): string {
  if (isChatUnavailableError(err)) return chatUnavailableMessage()
  if (typeof err === 'string' && err.trim()) return describeThreadError(err.trim())
  if (isRecord(err)) {
    const message = text(err.message) || text(err.error)
    if (message) return describeThreadError(message)
  }
  return fallback
}

/** 目标机上常驻的旧版 server 不认识新 Agent 时，原始报错只说"agent 只能是 …"，看不出该怎么办。 */
export function agentOpenErrorText(label: string, err: unknown, fallback: string): string {
  const message = friendlyError(err, fallback)
  if (/agent 只能是/.test(message)) {
    return t('目标机上的 QingCode 服务是旧版本，还不支持 {label}。等该目标的对话都结束后，在电脑上重新连接即可更新。', { label })
  }
  return message
}

export function errorCode(err: unknown): string {
  if (!isRecord(err)) return ''
  return text(err.code)
}

/** 连接新 SSH 主机时手机端不能确认指纹，必须由电脑端处理。 */
export function isHostKeyError(err: unknown): boolean {
  const source = `${errorCode(err)} ${friendlyError(err, '')}`
  return /hostkey|host_key|known_hosts|knownhosts|主机指纹|主机密钥|指纹变化|请在电脑上确认/i.test(source)
}

export function hostKeyMessage(err: unknown, fallback = t('连接失败')): string {
  return isHostKeyError(err) ? HOST_KEY_HINT : friendlyError(err, fallback)
}

/**
 * Claude Code 把斜杠命令以 `<command-name>/clear</command-name><command-args>…` 的标记存进首条消息，
 * 直接当标题会显示一串标签；还原成用户实际输入的命令，其余标签去掉。
 */
export function cleanThreadText(value: string): string {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(value)?.[1]?.trim()
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(value)?.[1]?.trim()
    return args ? `${name} ${args}` : name
  }
  return value.replace(/<\/?[a-z][\w-]*>/gi, '').trim()
}

export function toThreadSummaries(value: unknown, agent: AgentKind = 'codex'): ThreadSummary[] {
  const data = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : []
  const summaries: ThreadSummary[] = []
  for (const entry of data) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    if (!id) continue
    const preview = withoutLeadingImages(stripUserAttachmentNotes(cleanThreadText(withoutAgentToolGuide(text(entry.preview)))))
    const activity = threadActivityFromStatus(entry.status)
    const forkedFrom = text(entry.forkedFromId)
    summaries.push({
      id,
      title: cleanThreadText(text(entry.name)) || preview.split('\n')[0]?.trim() || t('未命名对话'),
      preview: preview.length > 160 ? `${preview.slice(0, 160)}…` : preview,
      cwd: text(entry.cwd),
      // 排序优先用 recencyAt（Codex 专供排序的时间）：恢复会话也会刷新 updatedAt，点开一下就被顶到最上面。
      updatedAt: toTimestamp(entry.recencyAt ?? entry.updatedAt ?? entry.createdAt),
      ...(toTimestamp(entry.createdAt) ? { createdAt: toTimestamp(entry.createdAt) } : {}),
      agent,
      ...(activity ? { activity } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
    })
  }
  return summaries.sort(byUpdatedAt)
}

/** 按更新时间从新到旧排列，与电脑侧栏的会话顺序一致。 */
export const byUpdatedAt = (a: Pick<ThreadSummary, 'updatedAt'>, b: Pick<ThreadSummary, 'updatedAt'>) =>
  b.updatedAt - a.updatedAt

/** 目录浏览：Windows 与 POSIX 路径都要能回到上一级。 */
export function parentPath(path: string): string | null {
  const normalized = path.replace(/[\\/]+$/, '')
  if (!normalized) return null
  const slash = normalized.lastIndexOf('/')
  const backslash = normalized.lastIndexOf('\\')
  const index = Math.max(slash, backslash)
  if (index < 0) return null
  if (index === 0) return normalized.startsWith('/') ? '/' : null
  const parent = normalized.slice(0, index)
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`
  return parent || null
}

export function joinPath(base: string, name: string): string {
  if (!base) return name
  const separator = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return base.endsWith(separator) ? `${base}${name}` : `${base}${separator}${name}`
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/** 列表里的时间：今天只写时刻，昨天写「昨天」，更早沿用日期加时刻。 */
export function formatListTime(ms: number, now = Date.now()): string {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000)
  if (!(ms > 0) || (days !== 0 && days !== 1)) return formatTime(ms)
  const clock = new Date(ms).toLocaleTimeString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })
  return days === 0 ? clock : t('昨天 {clock}', { clock })
}

/** §12 的引用格式：多行逐行加 "> "，评论可空，注释块与正文之间空一行。 */
export function quoteText(value: string): string {
  return value
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
}

export function formatQuotedMessage(annotations: readonly Annotation[], input: string): string {
  const body = input.trim()
  const blocks = annotations
    .map((annotation) => {
      const quote = quoteText(annotation.quote.trim())
      const comment = annotation.comment.trim()
      return comment ? `${quote}\n${comment}` : quote
    })
    .filter((block) => block.trim() !== '')
  return blocks.length === 0 ? body : `${blocks.join('\n\n')}\n\n${body}`
}

export type TurnErrorView = { title: string; detail: string }

const statusTitle = (status: number): string =>
  status === 429 ? t('已达用量上限或请求过多')
    : status === 401 || status === 403 ? t('模型服务认证失败或无权限')
      : status >= 500 ? t('模型服务暂时不可用')
        : t('模型服务拒绝了请求')

/**
 * 上游失败串常见形如 `429: {"message":"…"}`，原样显示是一大段 JSON。
 * 抽出状态码和说明文字；格式认不出时保留原文，不丢信息。
 */
export function formatTurnError(raw: string): TurnErrorView {
  const source = raw.trim()
  // Claude Code 的格式：`API Error: Request rejected (429) · 说明`
  const claude = /^API Error:[^(]*\(([45]\d\d)\)\s*(?:·\s*)?([\s\S]*)$/.exec(source)
  if (claude) {
    const title = t('{title}（{status}）', { title: statusTitle(Number(claude[1])), status: claude[1]! })
    return { title, detail: claude[2]!.trim() }
  }
  const match = /^([45]\d\d)(?:\s*[:：]\s*|\s+)([\s\S]+)$/.exec(source)
  if (!match) return { title: t('本轮失败'), detail: source }
  const status = Number(match[1])
  let detail = match[2]!.trim()
  try {
    const parsed: unknown = JSON.parse(detail)
    if (isRecord(parsed)) {
      const nested = isRecord(parsed.error) ? parsed.error : undefined
      const message = text(parsed.message) || text(nested?.message) || (typeof parsed.error === 'string' ? parsed.error : '')
      if (message) detail = message
    }
  } catch {
    // 非 JSON 正文直接展示
  }
  return { title: t('{title}（{status}）', { title: statusTitle(status), status }), detail }
}
