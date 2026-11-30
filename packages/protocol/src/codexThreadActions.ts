import { hasOwn, isRecord } from './guards'

export const CODEX_THREAD_ACTION_FIELDS = {
  'thread/goal/get': ['threadId'],
  'thread/goal/set': ['threadId', 'origin', 'objective', 'status', 'tokenBudget'],
  'thread/goal/clear': ['threadId', 'origin'],
  'review/start': ['threadId', 'target'],
} as const

export type CodexThreadActionMethod = keyof typeof CODEX_THREAD_ACTION_FIELDS

export function isCodexThreadActionMethod(method: string): method is CodexThreadActionMethod {
  return hasOwn(CODEX_THREAD_ACTION_FIELDS, method)
}

function validReviewTarget(value: unknown): boolean {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  switch (value.type) {
    case 'uncommittedChanges': return keys.length === 1
    case 'baseBranch': return keys.length === 2 && typeof value.branch === 'string' && !!value.branch.trim()
    case 'commit': return keys.length === 3 && typeof value.sha === 'string' && /^[\da-f]{4,64}$/i.test(value.sha) &&
      (value.title === null || typeof value.title === 'string')
    case 'custom': return keys.length === 2 && typeof value.instructions === 'string' && !!value.instructions.trim()
    default: return false
  }
}

export function validCodexThreadActionParams(method: CodexThreadActionMethod, args: unknown): args is Record<string, unknown> {
  if (!isRecord(args) || typeof args.threadId !== 'string' || !args.threadId.trim()) return false
  if (method === 'review/start') return validReviewTarget(args.target)
  if (method === 'thread/goal/get') return true
  if (args.origin !== 'user') return false
  if (method === 'thread/goal/clear') return true
  return (args.status === undefined || args.status === 'active' || args.status === 'paused') &&
    (args.objective === undefined || (typeof args.objective === 'string' && !!args.objective.trim() && [...args.objective].length <= 4000)) &&
    (args.tokenBudget == null || (typeof args.tokenBudget === 'number' && Number.isSafeInteger(args.tokenBudget) && args.tokenBudget > 0))
}
