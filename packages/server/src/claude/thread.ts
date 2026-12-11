import { buildThread, type Json, type SessionMeta } from '../agentV2'

export function buildClaudeThread(meta: SessionMeta): Json {
  return buildThread(meta, { modelProvider: 'anthropic', cliVersion: 'claude' })
}
