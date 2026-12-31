import { t } from '@qn/codex-client'
import { useLayoutEffect } from 'react'
import { agentLabel } from '../agents'
import { registerBackHandler } from '../backStack'
import { useApp, type ListedConversation } from '../store'
import { threadPreviewLine } from '../workspaceModel'
import { Header } from './ui'

export function OpeningConversation({ selection }: { selection: ListedConversation }) {
  const cancel = useApp(s => s.cancelPendingNavigation)
  useLayoutEffect(() => registerBackHandler(cancel), [cancel])
  const excerpt = threadPreviewLine(selection.title, selection.preview)
  return <>
    <Header title={selection.title} subtitle={agentLabel(selection.agent)} onBack={cancel} />
    <main className="qn-body" role="status">
      {excerpt && <p className="mb-5 line-clamp-3 wrap-anywhere text-qn-muted">{excerpt}</p>}
      <div aria-hidden className="mb-3 space-y-2">
        <div className="h-3 w-2/3 rounded bg-qn-border" />
        <div className="h-3 w-1/2 rounded bg-qn-border" />
      </div>
      <span className="text-sm text-qn-muted">{t('正在打开对话…')}</span>
    </main>
  </>
}
