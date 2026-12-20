import { createContext, useContext, useMemo } from 'react'
import type { LinkContext } from '../features/files'
import { useCodex } from '../store/codex'

export const MessageFileContext = createContext<LinkContext | undefined>(undefined)

/** 当前项目（目标 + 目录）：消息里的本地文件链接、路径按它解析并在文件面板打开。 */
export function useMessageFileContext(): LinkContext | null {
  const context = useContext(MessageFileContext)
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const agent = useCodex((s) => s.currentAgent)
  return useMemo(() => context ?? (targetId ? { targetId, cwd: cwd ?? '', agent } : null), [context, targetId, cwd, agent])
}
