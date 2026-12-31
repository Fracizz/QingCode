import { hasOwn, isRecord } from './guards'

export const CODEX_THREAD_ACTION_FIELDS = {
  'qingcode/thread/recover': ['threadId', 'mode', 'model', 'turnId'],
  'thread/goal/get': ['threadId'],
  'thread/goal/set': ['threadId', 'origin', 'objective', 'status', 'tokenBudget'],
  'thread/goal/clear': ['threadId', 'origin'],
} as const

export type CodexThreadActionMethod = keyof typeof CODEX_THREAD_ACTION_FIELDS

export function isCodexThreadActionMethod(method: string): method is CodexThreadActionMethod {
  return hasOwn(CODEX_THREAD_ACTION_FIELDS, method)
}

export function validCodexThreadActionParams(method: CodexThreadActionMethod, args: unknown): args is Record<string, unknown> {
  if (!isRecord(args) || typeof args.threadId !== 'string' || !args.threadId.trim()) return false
  if (method === 'qingcode/thread/recover') {
    if (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim())) return false
    return args.mode === 'switch' ? !!args.model && args.turnId === undefined
      : (args.mode === 'retry' || args.mode === 'fork') && typeof args.turnId === 'string' && !!args.turnId.trim()
  }
  if (method === 'thread/goal/get') return true
  if (args.origin !== 'user') return false
  if (method === 'thread/goal/clear') return true
  return (args.status === undefined || args.status === 'active' || args.status === 'paused') &&
    (args.objective === undefined || (typeof args.objective === 'string' && !!args.objective.trim() && [...args.objective].length <= 4000)) &&
    (args.tokenBudget == null || (typeof args.tokenBudget === 'number' && Number.isSafeInteger(args.tokenBudget) && args.tokenBudget > 0))
}
