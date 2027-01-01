import { Check, ChevronLeft, Copy, Ellipsis, EllipsisVertical, FileCode, Pencil, Quote, Split, TextCursor } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { claudeModelName, t } from '@qn/codex-client'
import { copyWithFeedback } from '../clipboard'
import { MESSAGE_PASSAGE } from './HoldMenu'
import { useInlineSelection } from './InlineSelection'
import { MessageTextSelection, PassagePicker, QUOTE_LIMIT, type PassageList } from './MessageTextSelection'
import { Button, Dialog, SheetAction } from './ui'

export function MessageCopyButton({ text, label, className }: { text: string | (() => string); label: string; className: string }) {
  const [copied, setCopied] = useState(0)
  const latestCopy = useRef(0)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(0), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copy() {
    const request = ++latestCopy.current
    const ok = await copyWithFeedback(typeof text === 'string' ? text : text())
    if (request === latestCopy.current) setCopied(ok ? request : 0)
  }

  return <Button variant="ghost" className={`qn-icon-button ${className}`} aria-label={copied ? t('已复制') : label} onClick={() => void copy()}>
    {copied ? <Check size={15} className="text-qn-ok" aria-hidden /> : <Copy size={15} aria-hidden />}
  </Button>
}

/** 仅长按时把次要操作放在第二页。菜单按钮仍打开完整列表。 */
function MessageActionRow({ children, more }: { children: ReactNode; more?: ReactNode }) {
  const [second, setSecond] = useState(false)
  if (!more) return <div className="qn-sheet-actions">{children}</div>
  return <div className="qn-action-pages">
    <div key={String(second)} className="qn-sheet-actions">{second ? more : children}</div>
    <button type="button" aria-label={second ? t('返回') : t('更多操作')} className="qn-action-page"
      onClick={() => setSecond(!second)}>
      {second ? <ChevronLeft size={20} aria-hidden /> : <EllipsisVertical size={20} aria-hidden />}
    </button>
  </div>
}

export function MessageActions({ text, model, onQuote, getPlainText, onEdit, onFork, holdRef, hideToolbar, translationAction }: {
  text: string; model?: string; onQuote?: (text: string) => void; getPlainText?: () => string; onEdit?: () => void; onFork?: () => void
  holdRef?: RefObject<HTMLElement | null>
  hideToolbar?: boolean
  translationAction?: ReactNode
}) {
  const { anchor, open, selected, overlay } = useInlineSelection(holdRef)
  const [selection, setSelection] = useState<string | PassageList | null>(null)
  const close = () => open(null)
  const hasText = Boolean(text.trim())
  if (!hasText && !onEdit) return translationAction ?? null
  const compact = anchor?.x !== undefined
  const code = anchor?.code
  const plainText = () => getPlainText?.() || text

  // 按显示的正文分段，保留代码块里的空行。用节点定位长按处，重复的段落也能选对。
  function choosePassage() {
    const body = holdRef?.current
    if (!body) return
    const passages: string[] = []
    let initial = 0
    for (const node of body.querySelectorAll<HTMLElement>(MESSAGE_PASSAGE)) {
      if (body.contains(node.closest('dialog, [hidden]'))) continue
      let value = node.innerText ?? node.textContent
      // 嵌套列表的子项和独立段落会各自列出，只保留当前项自己的行内文字。
      if (node.matches('li') && node.querySelector('ul, ol, p, pre')) {
        value = [...node.childNodes].filter(child => !(child instanceof Element && child.matches('ul, ol, p, pre')))
          .map(child => child.textContent).join('')
      }
      value = node.matches('pre') ? value.replace(/\n$/, '') : value.trim()
      if (!value.trim()) continue
      if (node === anchor?.element) initial = passages.length
      passages.push(value)
    }
    if (!passages.length) passages.push(plainText())
    setSelection({ passages, initial })
    close()
  }

  function copy(value: string) {
    // 局域网 HTTP 网页上的复制回退需要先关掉原生弹层，才能选中临时文本框。
    flushSync(close)
    void copyWithFeedback(value)
  }

  function quote(value: string) {
    flushSync(close)
    if (value.length > QUOTE_LIMIT) setSelection(value)
    else onQuote?.(value)
  }

  const selectText = hasText && holdRef && <SheetAction icon={TextCursor} onClick={() => {
    setSelection(code || plainText())
    close()
  }}>{t('选择')}</SheetAction>
  const canQuotePassage = Boolean(hasText && getPlainText && holdRef && onQuote)
  const copyMarkdown = hasText && getPlainText && <SheetAction icon={FileCode} onClick={() => copy(text)}>{t('复制 Markdown 源文')}</SheetAction>
  const fork = onFork && <SheetAction icon={Split} onClick={() => { close(); onFork() }}>{t('新建对话继续')}</SheetAction>
  const more = compact && (copyMarkdown || fork) && <>{copyMarkdown}{fork}</>
  const copyLabel = getPlainText ? (compact ? t('复制') : t('复制纯文本')) : t('复制文本')
  const menu = typeof selection === 'string'
    ? <MessageTextSelection text={selection} onQuote={onQuote} onClose={() => setSelection(null)} />
    : selection && onQuote
    ? <PassagePicker list={selection} onQuote={onQuote} onSelect={setSelection} onClose={() => setSelection(null)} />
    : anchor && (
      <Dialog openedByLongPress={compact} actionBar={compact} anchor={anchor} overlay={overlay} title={t('消息操作')} onClose={close}>
        {code ? (
          <div className="qn-sheet-actions">
            <SheetAction icon={Copy} onClick={() => copy(selected ?? code)}>{t('复制代码')}</SheetAction>
            {onQuote && <SheetAction icon={Quote} onClick={() => quote(selected ?? code)}>{t('引用代码')}</SheetAction>}
            {selectText}
          </div>
        ) : <>
          {!compact && model && <p className="qn-popup-caption" dir="ltr">{t('回复模型：{model}', { model: claudeModelName(model) })}</p>}
          <MessageActionRow more={more}>
            {hasText && <SheetAction icon={Copy} onClick={() => copy(selected ?? plainText())}>{copyLabel}</SheetAction>}
            {!compact && copyMarkdown}
            {selectText}
            {canQuotePassage && <SheetAction icon={Quote} onClick={() => selected ? quote(selected) : choosePassage()}>{t('引用')}</SheetAction>}
            {hasText && onQuote && !getPlainText && <SheetAction icon={Quote} onClick={() => quote(selected ?? text)}>{t('引用到对话')}</SheetAction>}
            {!compact && fork}
            {onEdit && <SheetAction icon={Pencil} onClick={() => { close(); onEdit() }}>{t('编辑并重发')}</SheetAction>}
          </MessageActionRow>
        </>}
      </Dialog>
    )
  // A wrapper would take up space and push the conversation down while the menu is open.
  if (hideToolbar) return <>{translationAction}{menu}</>

  return (
    <div className="qn-message-actions" data-reply={getPlainText ? true : undefined}>
      {hasText && getPlainText && <MessageCopyButton text={text} label={t('复制 Markdown 源文')} className="qn-reply-action" />}
      {canQuotePassage && <Button variant="ghost" className="qn-icon-button qn-reply-action" aria-label={t('引用')}
        aria-haspopup="dialog" onClick={choosePassage}><Quote size={15} aria-hidden /></Button>}
      {translationAction}
      <Button variant="ghost" className={`qn-icon-button ${getPlainText ? 'qn-reply-action' : 'qn-message-more'}`} aria-label={t('消息操作')}
        aria-haspopup="dialog" aria-expanded={!!anchor} onClick={(event) => open({ element: event.currentTarget })}><Ellipsis size={16} aria-hidden /></Button>
      {menu}
    </div>
  )
}
