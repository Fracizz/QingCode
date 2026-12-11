import { asRecord, finite, scalarText, type Json, type SessionMeta } from '../agentV2'
import type { ArchiveStore } from '../archiveStore'
import { nativeAgentCwd } from '../workspace/paths'
import { isLocalSlashCommand } from './localCommand'
import type { ClaudeSessionReader } from './sessionReader'
import { buildClaudeThread } from './thread'

/** SDKSessionInfo 的时间戳是毫秒，v2 Thread 用秒。 */
function msToSeconds(value: unknown): number | undefined {
  const num = finite(value)
  return num === null ? undefined : Math.floor(num / 1000)
}

export function sessionInfoToMeta(info: unknown, fallbackCwd: string): SessionMeta {
  const record = asRecord(info) ?? {}
  const preview = [scalarText(record.summary), scalarText(record.firstPrompt)].find((text) => text && !isLocalSlashCommand(text)) ?? ''
  return {
    id: scalarText(record.sessionId),
    cwd: scalarText(record.cwd) || fallbackCwd,
    // SDK 在没有真实提问时以 /clear 等本地命令作标题：跳过它们，都没有就留空，由客户端显示默认名称。
    preview,
    ...(typeof record.customTitle === 'string' ? { name: record.customTitle } : {}),
    ...(msToSeconds(record.createdAt) !== undefined
      ? { createdAt: msToSeconds(record.createdAt) }
      : {}),
    ...(msToSeconds(record.lastModified) !== undefined
      ? { updatedAt: msToSeconds(record.lastModified) }
      : {}),
  }
}

function threadListResponse(sessions: SessionMeta[], limit?: number): Json {
  const data = sessions
    .filter((meta) => meta.id.length > 0)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit)
    .map((meta) => buildClaudeThread(meta))
  return { data, nextCursor: null, backwardsCursor: null }
}

export async function listClaudeThreads(
  params: Json,
  reader: ClaudeSessionReader,
  archives: ArchiveStore,
): Promise<Json> {
  const limit = typeof params.limit === 'number' && Number.isSafeInteger(params.limit) && params.limit > 0
    ? params.limit : undefined
  const dirs = Array.isArray(params.cwd)
    ? [...new Set(params.cwd.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
      .map((dir) => nativeAgentCwd(dir)))]
    : [typeof params.cwd === 'string' ? nativeAgentCwd(params.cwd) : undefined]
  const metas = new Map<string, SessionMeta>()
  // 与 Codex 的 thread/list 一致：archived=true 只列归档，否则排除归档。
  const archived = params.archived === true
  for (const dir of dirs) {
    const infos = await reader.listSessions({ dir, limit, ...(Array.isArray(params.cwd) ? { includeWorktrees: false } : {}) })
    for (const info of infos) {
      const meta = sessionInfoToMeta(info, dir ?? process.cwd())
      if (!meta.id || metas.has(meta.id)) continue
      if (archives.has(meta.id) !== archived) continue
      metas.set(meta.id, meta)
    }
  }
  return threadListResponse([...metas.values()], limit)
}
