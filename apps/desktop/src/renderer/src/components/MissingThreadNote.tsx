import { useState } from 'react'
import { describeMissingThread, t } from '@qn/codex-client'
import { openDraft } from '../features/terminal/dockState'
import { useCodex } from '../store/codex'
import { ErrorNote, FeedbackAction } from './FeedbackRow'

const linkClass = 'underline underline-offset-2 disabled:opacity-60'

/** 打开失败的对话就地显示在主区，常驻到用户处理，给出归档、新建对话和重试。 */
export function MissingThreadNote() {
  const missing = useCodex((s) => s.missingThread?.targetId === s.currentTargetId ? s.missingThread : null)
  const viewingThread = useCodex((s) => s.currentThreadId !== null)
  const archiveMissingThread = useCodex((s) => s.archiveMissingThread)
  const dismissMissingThread = useCodex((s) => s.dismissMissingThread)
  const openThread = useCodex((s) => s.openThread)
  const [archiving, setArchiving] = useState(false)
  if (!missing) return null

  return (
    <div className="mb-3">
      <ErrorNote
        message={describeMissingThread(missing.agent, missing.title)}
        actions={(
          <>
            <FeedbackAction
              className={linkClass}
              disabled={archiving}
              onClick={() => {
                setArchiving(true)
                void archiveMissingThread().finally(() => setArchiving(false))
              }}
            >
              {archiving ? t('正在归档…') : t('归档')}
            </FeedbackAction>
            {/* 草稿页本身就是新对话，只在停留在其他对话时提供。 */}
            {viewingThread && (
              <FeedbackAction className={linkClass} disabled={archiving} onClick={() => openDraft()}>
                {t('新建对话')}
              </FeedbackAction>
            )}
          </>
        )}
        onRetry={archiving ? undefined : () => void openThread(missing.threadId, missing.agent)}
        onClose={dismissMissingThread}
      />
    </div>
  )
}
