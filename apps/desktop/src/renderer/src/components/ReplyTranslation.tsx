import { Languages, LoaderCircle } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { t, type ItemView } from '@qn/codex-client'
import { IconButton } from './ui'

export function TranslationToggle({ original, toggle, mobile }: {
  original: boolean
  toggle: () => void
  mobile?: boolean
}) {
  const label = original ? t('查看译文') : t('查看原文')
  const icon = <Languages size={14} aria-hidden />
  return mobile
    ? <button type="button" aria-label={label} className="qn-button qn-button-ghost qn-icon-button qn-reply-action" onClick={toggle}>{icon}</button>
    : <IconButton label={label} size="sm" tooltip={false} data-qn-tip={label} onClick={toggle}>{icon}</IconButton>
}

export function ReplyTranslation({ item, mobile, children }: {
  item: Extract<ItemView, { kind: 'agent' }>
  mobile?: boolean
  children: (text: string, translationAction: ReactNode) => ReactNode
}) {
  const [original, setOriginal] = useState(false)
  const { text, replyTranslation, translationStatus } = item
  const translated = item.streaming ? undefined : replyTranslation
  const action = translated && <TranslationToggle original={original} toggle={() => setOriginal(value => !value)} mobile={mobile} />
  return <>
    {!item.streaming && !translated && translationStatus && <span role="status" className="inline-flex min-h-7 items-center gap-1 text-xs text-qn-muted">
      {translationStatus === 'pending'
        ? <><LoaderCircle size={14} className="animate-spin" aria-hidden />{t('正在翻译…')}</>
        : t('翻译失败，已显示原文')}
    </span>}
    {children(!original && translated ? translated : text, action)}
  </>
}
