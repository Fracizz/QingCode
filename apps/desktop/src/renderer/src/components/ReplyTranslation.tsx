import { Languages, LoaderCircle } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { t, type ItemView } from '@qn/codex-client'
import { useManualReply } from './ReplyTranslationScope'
import { IconButton } from './ui'

export function TranslationToggle({ original, toggle, mobile, className = 'qn-reply-action' }: {
  original: boolean
  toggle: () => void
  mobile?: boolean
  className?: string
}) {
  const label = original ? t('查看译文') : t('查看原文')
  return <TranslationAction label={label} onClick={toggle} mobile={mobile} className={className} />
}

function TranslationAction({ label, onClick, mobile, className = 'qn-reply-action' }: {
  label: string; onClick: () => void; mobile?: boolean; className?: string
}) {
  const icon = <Languages size={14} aria-hidden />
  return mobile
    ? <button type="button" aria-label={label} className={`qn-button qn-button-ghost qn-icon-button ${className}`} onClick={onClick}>{icon}</button>
    : <IconButton label={label} size="sm" tooltip={false} data-qn-tip={label} onClick={onClick}>{icon}</IconButton>
}

export function useTranslationView(text: string, translated?: string) {
  const [original, setOriginal] = useState(false)
  return {
    text: !original && translated ? translated : text,
    original,
    toggle: () => setOriginal(value => !value),
  }
}

export function ReplyTranslation({ item, mobile, children }: {
  item: Extract<ItemView, { kind: 'agent' }>
  mobile?: boolean
  children: (text: string, translationAction: ReactNode) => ReactNode
}) {
  const { text, replyTranslation, translationStatus } = item
  const translated = item.streaming ? undefined : replyTranslation
  const view = useTranslationView(text, translated)
  const manual = useManualReply()
  const turnId = !item.streaming && !translated ? manual?.turns.get(item.id) : undefined
  const [request, setRequest] = useState<'pending' | 'failed' | 'unchanged'>()
  const translate = async () => {
    if (!manual || !turnId || request === 'pending') return
    setRequest('pending')
    try {
      const result = await manual.request({ threadId: manual.threadId, turnId, itemId: item.id, text })
      setRequest(result.accepted ? undefined : 'unchanged')
    } catch { setRequest('failed') }
  }
  const status = !item.streaming && !translated && ((turnId && request) || translationStatus)
  const action = translated ? <TranslationToggle original={view.original} toggle={view.toggle} mobile={mobile} />
    : status === 'pending' ? (
      <span role="status" data-reply-translation-status={status} className="inline-flex items-center gap-1 text-xs text-qn-muted">
        <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden />{t('正在翻译…')}
      </span>
    ) : (status || turnId) ? <>
      {status && <span role="status" data-reply-translation-status={status} className="text-xs text-qn-muted">
        {status === 'unchanged' ? t('无需翻译') : t('翻译失败，已显示原文')}
      </span>}
      {turnId && status !== 'unchanged' && <TranslationAction label={status === 'failed' ? t('重试翻译') : t('翻译这条回复')}
        mobile={mobile} onClick={() => void translate()} />}
    </> : null
  return children(view.text, action)
}
