import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { SquareTerminal } from 'lucide-react'
import { FeedbackAction, FeedbackRow } from '../../components/FeedbackRow'
import { threadKey } from '../../lib/threads'
import { useThreadPrefs } from '../../store/threadPrefs'
import { openAgentTerminal } from './agentConversation'
import { useTerminalDock } from './dockState'
import type { TerminalChatLock } from './terminalChatLock'

const noteClassName = 'mb-2 rounded-lg bg-qn-inset px-3 py-2 text-ui leading-5 text-qn-muted'
const actionClassName = 'px-1 text-qn-text underline underline-offset-2'

/** 终端对话在对话页的只读提示，给出回到终端或改在对话中继续的入口。 */
export function TerminalChatNote({ lock, targetId, cwd, agent, threadId }: {
  lock: NonNullable<TerminalChatLock>
  targetId: string
  cwd: string
  agent: AgentKind
  threadId: string
}) {
  if (lock.state === 'live') {
    return (
      <FeedbackRow
        className={noteClassName}
        icon={<SquareTerminal size={15} className="text-qn-ok" />}
        message={t('这个对话正在终端里运行，这里只读，避免与 CLI 同时写入。')}
        actions={(
          <FeedbackAction className={actionClassName}
            onClick={() => useTerminalDock.getState().focus({ targetId, cwd, termId: lock.termId })}>
            {t('转到终端')}
          </FeedbackAction>
        )}
      />
    )
  }
  return (
    <FeedbackRow
      className={noteClassName}
      icon={<SquareTerminal size={15} />}
      message={t('这个对话来自终端，CLI 已退出，这里只读。')}
      actions={(
        <>
          {/* CLI 已退出，没有进程占用这个会话，直接续接原会话而不是分支。 */}
          <FeedbackAction className={actionClassName} onClick={() => openAgentTerminal(targetId, cwd, { kind: agent, from: threadId })}>
            {t('在终端中继续')}
          </FeedbackAction>
          <FeedbackAction className={actionClassName}
            onClick={() => useThreadPrefs.getState().unmarkTerminal(targetId, threadKey(agent, threadId))}>
            {t('在对话中继续')}
          </FeedbackAction>
        </>
      )}
    />
  )
}
