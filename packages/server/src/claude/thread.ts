import { AGENT_CAPABILITIES } from '@qn/protocol'
import { buildThread, type Json, type SessionMeta, type ThreadConfig } from '../agentV2'

export function buildClaudeThread(meta: SessionMeta, turns: Json[] = [], config: ThreadConfig = {}): Json {
  return {
    ...buildThread(meta, { modelProvider: 'anthropic', cliVersion: 'claude-agent-sdk' }, turns, config),
    // 旧服务不返回此字段，客户端据此隐藏压缩说明输入框。
    compactInstructions: true,
    ...(!meta.ephemeral ? { claudeFirstTurnReset: AGENT_CAPABILITIES.claude.claudeFirstTurnReset } : {}),
  }
}
