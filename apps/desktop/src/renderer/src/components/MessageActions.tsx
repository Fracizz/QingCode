import { useEffect, useRef, useState } from 'react'
import { Check, Copy, MoreHorizontal, Split } from 'lucide-react'
import { claudeModelName, t } from '@qn/codex-client'
import { copyText } from '../lib/clipboard'
import { markdownToPlainText } from '../lib/markdown'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from './primitives'
import { IconButton } from './ui'

/** 回复下方的操作条：平时半隐，悬停消息时显出（参考 Codex），避免每条回复都挂一排按钮。 */
export function MessageActions({
  markdown,
  model,
  onContinue,
}: {
  markdown: string
  model?: string
  onContinue?: () => void
}) {
  const [feedback, setFeedback] = useState<{ ok: boolean; label: string } | null>(null)
  const latestCopy = useRef(0)

  const copy = async (value: string, label: string) => {
    const request = ++latestCopy.current
    const ok = await copyText(value)
    if (request === latestCopy.current) setFeedback({ ok, label: ok ? label : t('复制失败') })
  }

  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(null), feedback.ok ? 1600 : 4000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  return (
    <div data-feedback={Boolean(feedback)}
      className="mt-1 flex h-7 items-center gap-0.5 text-ui-sm text-qn-muted opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100 has-[[data-state=open]]:opacity-100 data-[feedback=true]:opacity-100">
      <IconButton label={t('复制 Markdown 原文')} className="h-7 w-7" onClick={() => void copy(markdown, t('已复制'))}>
        {feedback?.ok ? <Check size={14} className="text-qn-ok" /> : <Copy size={14} />}
      </IconButton>
      <Menu>
        <MenuTrigger asChild>
          <IconButton label={t('更多操作')} className="h-7 w-7">
            <MoreHorizontal size={15} />
          </IconButton>
        </MenuTrigger>
        <MenuContent className="qn-chat-float">
          {model && <MenuLabel className="max-w-xs break-words text-qn-muted" dir="ltr">{t('回复模型：{model}', { model: claudeModelName(model) })}</MenuLabel>}
          <MenuItem icon={<Copy size={14} />} onSelect={() => void copy(markdownToPlainText(markdown), t('已复制纯文本'))}>
            {t('复制为纯文本')}
          </MenuItem>
          {onContinue && (
            <MenuItem icon={<Split size={14} />} onSelect={onContinue}>
              {t('新建对话继续')}
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      <span role="status" className={feedback?.ok ? 'ml-1 text-qn-ok' : 'ml-1 text-qn-danger'}>{feedback?.label}</span>
    </div>
  )
}
