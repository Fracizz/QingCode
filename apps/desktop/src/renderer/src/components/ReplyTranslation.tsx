import { Languages, LoaderCircle } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { t, type ItemView } from '@qn/codex-client'

export function ReplyTranslation({ item, mobile, children }: {
  item: Extract<ItemView, { kind: 'agent' }>
  mobile?: boolean
  children: (text: string) => ReactNode
}) {
  const [original, setOriginal] = useState(false)
  const { text, replyTranslation, translationStatus } = item
  const style = 'inline-flex items-center gap-1 text-xs text-qn-muted'
  return <>
    {!item.streaming && (replyTranslation
      ? <button type="button" className={mobile ? 'qn-reply-translation' : 'qn-button-subtle qn-button-sm inline-flex items-center gap-1 text-qn-muted'}
        onClick={() => setOriginal(value => !value)}>
        <Languages size={14} aria-hidden />
        {original ? t('查看译文') : t('查看原文')}
      </button>
      : translationStatus && <span role="status" className={style + ' min-h-7'}>
        {translationStatus === 'pending'
          ? <><LoaderCircle size={14} className="animate-spin" aria-hidden />{t('正在翻译…')}</>
          : t('翻译失败，已显示原文')}
      </span>)}
    {children(!item.streaming && !original && replyTranslation ? replyTranslation : text)}
  </>
}
