import { t } from '@qn/codex-client'
import { CheckCheck } from 'lucide-react'
import { useAgentTerminals } from '../agentTerminals'
import { useApp } from '../store'
import { useAttention } from '../threadAttention'
import { markResultsRead, unreadResultThreads } from '../threadRead'
import type { WorkspaceThread } from '../workspace'

/** 对话列表的一键已读，没有新结果时不占位置。 */
export function MarkReadButton({ desktopId, threads }: { desktopId: string; threads: WorkspaceThread[] }) {
  // 状态来自会话、待处理和终端三处，任一变化都重算；只订阅数量，流式输出时不重绘。
  const count = () => unreadResultThreads(desktopId, threads).length
  useAttention(count)
  useAgentTerminals(count)
  const unread = useApp(count)
  if (!unread) return null
  return (
    <button type="button" className="qn-workspace-sort qn-workspace-read" aria-label={t('全部标为已读，{count} 个对话有新结果', { count: unread })}
      onClick={() => void markResultsRead(desktopId, threads)}>
      <span className="qn-workspace-sort-chip"><CheckCheck size={14} aria-hidden />
        <span className="qn-workspace-read-label" aria-hidden>{t('全部已读')}</span><span aria-hidden>{unread}</span></span>
    </button>
  )
}
