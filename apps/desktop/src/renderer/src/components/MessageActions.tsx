import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, Copy, ImageIcon, MoreHorizontal, Reply, Split } from 'lucide-react'
import { claudeModelName, t } from '@qn/codex-client'
import { copyPng } from '../features/composer/imageClipboard'
import { copyText } from '../lib/clipboard'
import { cn } from '../lib/cn'
import { markdownToPlainText } from '../lib/markdown'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from './primitives'
import { IconButton } from './ui'

/**
 * 回复下方的操作条和完成时间：平时隐藏，悬停消息时显出（参考 Codex），避免每条回复都挂一排按钮。
 * 在消息流中占用条目间距（见 messageSpacing），隐藏时正文与下一条之间不留大片空白。
 */
export function MessageActions({
  markdown,
  contentRef,
  model,
  onReply,
  onContinue,
  translationAction,
  time,
}: {
  markdown: string
  /** 已渲染的正文，复制为图片时按它排版。 */
  contentRef?: RefObject<HTMLElement | null>
  model?: string
  /** 把整条回复加入草稿。 */
  onReply?: (text: string) => void
  onContinue?: () => void
  translationAction?: ReactNode
  time?: ReactNode
}) {
  const [feedback, setFeedback] = useState<{ ok?: boolean; label: string } | null>(null)
  const latestCopy = useRef(0)

  const copy = async (value: string, label: string) => {
    const request = ++latestCopy.current
    const ok = await copyText(value)
    if (request === latestCopy.current) setFeedback({ ok, label: ok ? label : t('复制失败') })
  }

  const copyAsImage = async () => {
    const request = ++latestCopy.current
    let failure = t('复制失败')
    setFeedback({ label: t('正在生成图片…') })
    const ok = await copyPng(async () => {
      const { MessageImageTooLongError, renderMessageImage } = await import('../lib/messageImage')
      try {
        if (!contentRef?.current) throw new Error('message content is unmounted')
        return await renderMessageImage(contentRef.current)
      } catch (error) {
        if (error instanceof MessageImageTooLongError) failure = error.message
        throw error
      }
    })
    if (request === latestCopy.current) setFeedback({ ok, label: ok ? t('已复制图片') : failure })
  }

  useEffect(() => {
    // 生成图片期间没有结果，提示保留到完成。
    if (feedback?.ok === undefined) return
    const timer = window.setTimeout(() => setFeedback(null), feedback.ok ? 1600 : 4000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  return (
    <div data-feedback={Boolean(feedback)}
      className="mb-(--qn-message-actions-overlap,0px) flex h-6 items-center gap-0.5 text-ui-sm text-qn-muted opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100 has-[[data-state=open]]:opacity-100 has-[[data-reply-translation-status]]:opacity-100 data-[feedback=true]:opacity-100">
      <IconButton label={t('复制 Markdown 原文')} size="sm" onClick={() => void copy(markdown, t('已复制'))}>
        {feedback?.ok ? <Check size={14} className="text-qn-ok" /> : <Copy size={14} />}
      </IconButton>
      {translationAction}
      {onReply && <IconButton label={t('回复这条消息')} size="sm" onClick={() => onReply(markdown)}><Reply size={14} /></IconButton>}
      <Menu>
        <MenuTrigger asChild>
          <IconButton label={t('更多操作')} size="sm">
            <MoreHorizontal size={14} />
          </IconButton>
        </MenuTrigger>
        <MenuContent className="qn-chat-float">
          {model && <MenuLabel className="max-w-xs break-words text-qn-muted" dir="ltr">{t('回复模型：{model}', { model: claudeModelName(model) })}</MenuLabel>}
          <MenuItem icon={<Copy size={14} />} onSelect={() => void copy(markdownToPlainText(markdown), t('已复制纯文本'))}>
            {t('复制为纯文本')}
          </MenuItem>
          {contentRef && (
            <MenuItem icon={<ImageIcon size={14} />} onSelect={() => void copyAsImage()}>
              {t('复制为图片')}
            </MenuItem>
          )}
          {onContinue && (
            <MenuItem icon={<Split size={14} />} onSelect={onContinue}>
              {t('新建对话继续')}
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      {time}
      <span role="status" className={cn('ml-1', feedback?.ok ? 'text-qn-ok' : feedback?.ok === false && 'text-qn-danger')}>{feedback?.label}</span>
    </div>
  )
}
