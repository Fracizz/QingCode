// term.* 处理函数登记与 daemon 级终端管理器单例。
import os from 'node:os'
import path from 'node:path'
import { isAgentSessionId } from '@qn/protocol'
import type { WorkspaceHandlers } from '../workspace/registry'
import type { PtyBackendResolver } from './backend'
import {
  parseAttachParams,
  parseOpenParams,
  parsePrewarmParams,
  parseResizeParams,
  parseSnapshotParams,
  parseTermId,
  parseWriteParams,
} from './logic'
import { ClaudeAgentsSkills } from '../claude/agentsSkills'
import { ClaudeHookServer } from './claudeHookServer'
import { parseChatInput, parseChatRead, parseChatRestart } from './terminalChat'
import { parseQueue } from './chatQueue'
import { TerminalManager } from './manager'
import { normalizeHibernateMs } from './hibernate'
import { termError } from './logic'

export type { PtyBackendImpl, PtyBackendResolver, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
export { createDefaultResolver } from './posix'
export { TerminalManager } from './manager'

let manager: TerminalManager | null = null

/** 一个 daemon 进程一份：终端跨连接存活，必须挂在进程级而不是连接级。 */
export function terminalManager(): TerminalManager {
  // 可切换目录的 CLI 在专用空目录预热，领取时切到目标项目（docs/agent-adapters.md §2.2）。
  // Claude 终端经官方 --settings 登记 HTTP Hook 上报状态（docs/agent-adapters.md §2.4 状态识别）。
  manager ??= new TerminalManager({
    roamingDir: path.join(os.homedir(), '.qingcode', 'cli-prewarm'),
    claudeHooks: new ClaudeHookServer(),
    agentsSkills: new ClaudeAgentsSkills(),
  })
  return manager
}

/** T31 接入 Windows ConPTY 的入口：daemon 启动早期调用一次。 */
export function setPtyBackendResolver(resolver: PtyBackendResolver): void {
  terminalManager().setResolver(resolver)
}

/** 测试钩子：替换单例（传 null 重置）。 */
export function setTerminalManagerForTest(next: TerminalManager | null): void {
  manager = next
}

export const terminalHandlers: WorkspaceHandlers = {
  'term.open': async (p, ctx) => terminalManager().open(parseOpenParams(p), ctx),
  'term.prewarm': async (p) => terminalManager().prewarm(parsePrewarmParams(p)),
  'term.chatQueue': async (p) => terminalManager().chatQueue(parseQueue(p)),
  'term.chatRead': async (p) => terminalManager().chatRead(parseChatRead(p)),
  'term.chatInput': async (p) => terminalManager().submitChatInput(parseChatInput(p)),
  'term.chatRestart': async (p) => terminalManager().restartFullAccess(parseChatRestart(p)),
  'term.write': async (p) => {
    const { termId, data, shortcut } = parseWriteParams(p)
    return terminalManager().write(termId, data, shortcut)
  },
  'term.resize': async (p, ctx) => {
    const { termId, cols, rows } = parseResizeParams(p)
    return terminalManager().resize(termId, cols, rows, ctx)
  },
  'term.close': async (p) => terminalManager().close(parseTermId(p.termId, 'term.close')),
  'term.attach': async (p, ctx) => {
    const { termId, sinceSeq } = parseAttachParams(p)
    return terminalManager().attach(termId, sinceSeq, ctx)
  },
  'term.detach': async (p, ctx) => terminalManager().detach(parseTermId(p.termId, 'term.detach'), ctx),
  'term.snapshot': async (p) => {
    const { termId, ...snapshot } = parseSnapshotParams(p)
    return terminalManager().snapshot(termId, snapshot)
  },
  'term.list': async (_p, ctx) => terminalManager().list(ctx),
  'term.hibernate': async (p) => {
    const idleMs = normalizeHibernateMs(p.idleMs)
    if (idleMs === null) throw termError('params', 'term.hibernate 的 idleMs 必须是非负毫秒数')
    return terminalManager().setHibernate(idleMs)
  },
  'term.agentSession': async (p) => {
    const termId = parseTermId(p.termId, 'term.agentSession')
    if (!isAgentSessionId(p.sessionId)) throw termError('params', 'term.agentSession 的 sessionId 不合法')
    return terminalManager().setCodexSession(termId, p.sessionId)
  },
}
