import { t } from '@qn/codex-client'
import type { ThreadSummary } from '../../lib/threads'
import { pendingSendKey, useCodex } from '../../store/codex'

export function useThreadChangeLabel(targetId: string, thread: ThreadSummary) {
  const key = pendingSendKey({ targetId, agent: thread.agent, threadId: thread.id })
  const action = useCodex((state) => state.threadChanges.get(key))
  switch (action) {
    case 'archive': return t('正在归档…')
    case 'restore': return t('恢复中…')
    case 'delete': return t('删除中…')
  }
}
