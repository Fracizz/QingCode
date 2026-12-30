import { Languages, LoaderCircle } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { t, type ItemView } from '@qn/codex-client'
import { IconButton } from './ui'

export function TranslationToggle({ original, toggle, mobile, className = 'qn-reply-action' }: {
  original: boolean
  toggle: () => void
  mobile?: boolean
  className?: string
}) {
  const label = original ? t('查看译文') : t('查看原文')
  const icon = <Languages size={14} aria-hidden />
  return mobile
    ? <button type="button" aria-label={label} className={`qn-button qn-button-ghost qn-icon-button ${className}`} onClick={toggle}>{icon}</button>
    : <IconButton label={label} size="sm" tooltip={false} data-qn-tip={label} onClick={toggle}>{icon}</IconButton>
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
  const status = !item.streaming && !translated && translationStatus
  const action = status ? (
    <span role="status" data-reply-translation-status={status} className="inline-flex items-center gap-1 text-xs text-qn-muted">
      {status === 'pending'
        ? <><LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden />{t('正在翻译…')}</>
        : t('翻译失败，已显示原文')}
    </span>
  ) : translated && <TranslationToggle original={view.original} toggle={view.toggle} mobile={mobile} />
  return children(view.text, action)
}
