import { useRef, useState } from 'react'
import { Check, CircleAlert, Copy, FileText, ImageIcon, Pencil, Play, Quote, RotateCcw, X } from 'lucide-react'
import { attachmentReferenceText, attachmentTextPattern, editUserMessage, embeddedImageName, formatSentTime, joinDraftQuotes, sentMessageParts,
  splitComposerTokens, splitDraftQuotes, splitSentInlineCode, t,
  userFileReferences, type DraftQuote, type ItemView, type UserInput } from '@qn/codex-client'
import { RevisionEditor } from '../features/composer/RevisionEditor'
import { isAbsolutePath, joinPath } from '../features/files/fileLinks'
import type { LinkContext } from '../features/files'
import { LinkMenu } from '../features/files/LinkMenu'
import { openFile } from '../features/workspace/openers'
import { basename, imagePlaceholder, splitUserText, type SkillRef } from '../lib/attachments'
import { copyText } from '../lib/clipboard'
import { cn } from '../lib/cn'
import { ImagePreviewGroup } from './ImagePreview'
import { LoadingIcon } from './LoadingIcon'
import { MessageImage } from './MessageImage'
import { Tip } from './primitives'
import { useMessageFileContext } from './useMessageFileContext'
import { IconButton } from './ui'

export type ContinueAction = { disabled: boolean; onClick: () => void }

/** 用户消息：右侧灰色气泡，技能随原文显示；图片缩略图与附件标签放在气泡上方。 */
export function UserMessage({ item, attachmentContext, availableSkills, onEdit, editNote, onRewind, continueAction }: {
  item: Extract<ItemView, { kind: 'user' }>
  attachmentContext?: LinkContext
  availableSkills?: readonly SkillRef[]
  /** 回退原对话后发送修改后的消息。 */
  onEdit?: (text: string, input: UserInput[]) => Promise<boolean>
  editNote?: string
  onRewind?: () => void
  continueAction?: ContinueAction
}) {
  const [edit, setEdit] = useState<string | null>(null)
  // 编辑时引用以卡片展示，编辑器里只有正文，发送前再按原格式拼回
  const [quotes, setQuotes] = useState<DraftQuote[]>([])
  const [saving, setSaving] = useState(false)
  const [editFailed, setEditFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const currentContext = useMessageFileContext()
  const context = attachmentContext ?? currentContext
  const imagePreviewTriggers = useRef(new Map<number, HTMLButtonElement>())
  const parsed = splitUserText(item.text, item.skills)
  const files = userFileReferences(item, parsed)
  const { skills } = parsed
  const skillInputs = item.inputExtras?.filter((entry) => entry.type === 'skill')
  const images = item.images ?? []
  const visible = images.flatMap((src, index) => src.startsWith('data:image/')
    ? [{ src, name: parsed.images[index] ?? embeddedImageName(src, index) }] : [])
  const named = images.flatMap((path, index) => path.startsWith('data:image/')
    ? [] : [{ path, name: parsed.images[index] ?? basename(path) }])
  const fileAction = (path: string) => {
    if (!context) return undefined
    const resolved = isAbsolutePath(path) ? path : context.cwd && path.trim() && !/^[\w+.-]+:/.test(path)
      ? joinPath(context.cwd, path) : null
    return resolved ? { kind: 'file' as const, path: resolved, open: () => openFile({ targetId: context.targetId, path: resolved }) } : undefined
  }
  const pathAttachments = [
    ...named.map((entry) => ({ ...entry, Icon: ImageIcon })),
    ...files.map((entry) => ({ ...entry, Icon: FileText })),
  ].map((entry) => ({ ...entry, file: fileAction(entry.path) }))
  const attachmentLinks = new Map<string, { name: string; Icon: typeof ImageIcon; file?: ReturnType<typeof fileAction>; preview?: () => void }>()
  for (const { name, Icon, file } of pathAttachments) {
    const token = attachmentReferenceText(name)
    if (!attachmentLinks.has(token)) attachmentLinks.set(token, { name, Icon, file })
  }
  visible.forEach(({ name }, index) => {
    attachmentLinks.set(attachmentReferenceText(name), { name, Icon: ImageIcon,
      preview: () => imagePreviewTriggers.current.get(index)?.click() })
  })
  const parts = sentMessageParts(parsed.text, skills, item.answeredQuestions)
  const draft = edit === null ? null : joinDraftQuotes(quotes, edit, skills)
  const revision = draft === null ? null : editUserMessage(item, draft)
  const hasText = Boolean(revision?.text.trim())
  const canSave = Boolean(onEdit && revision && (hasText || revision.attachments.length))
  const timestamp = formatSentTime(item.sentAt)
  const pendingSteerLabel = item.pendingSteer ? t('等待读取引导…') : undefined

  const attachmentPattern = attachmentTextPattern(attachmentLinks.keys())
  const skillTokens = skills.map((name) => ({ name }))
  const renderText = (value: string, inlineCode = false) => splitComposerTokens(value, attachmentPattern, skillTokens).map(({ text, kind }, index) => {
    if (kind === 'skill') {
      const name = text.slice(1)
      // 历史里有结构化技能时使用发送时的路径；旧记录可按名称匹配当前项目的列表。
      const skill = skillInputs?.find((entry) => entry.name === name) ?? availableSkills?.find((entry) => entry.name === name)
      const file = skill?.path ? fileAction(skill.path) : undefined
      return file ? (
        <LinkMenu key={index} link={file}>
          <button type="button" data-qn-tip={skill?.path} aria-label={`${t('查看技能')} ${name}`}
            className="qn-user-skill hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
            onClick={file.open}>{text}</button>
        </LinkMenu>
      ) : <code key={index} className="qn-user-skill">{text}</code>
    }
    const link = kind === 'attachment' ? attachmentLinks.get(text) : undefined
    if (link) {
      const displayName = imagePlaceholder(link.name).slice(1, -1)
      const tooltip = displayName === text.slice(1, -1) ? undefined : link.name
      const label = <><link.Icon className="qn-reference-icon" aria-hidden />{displayName}</>
      const open = link.file?.open ?? link.preview
      if (!open) return <span key={index} className="qn-user-attachment" data-qn-tip={tooltip}>{label}</span>
      const button = (
        <button key={index} type="button" className="qn-user-attachment" data-qn-tip={tooltip}
          aria-label={link.preview ? t('预览 {name}', { name: link.name }) : `${t('打开附件')} ${link.name}`}
          aria-haspopup={link.preview ? 'dialog' : undefined} onClick={open}>{label}</button>
      )
      return link.file ? <LinkMenu key={index} link={link.file}>{button}</LinkMenu> : button
    }
    return inlineCode
      ? splitSentInlineCode(text).map((part, position) => part.code ? <code key={position} className="qn-inline-code">{part.text}</code> : part.text)
      : text
  })

  const resend = async () => {
    if (!onEdit || draft === null || !revision || !canSave || saving) return
    setSaving(true)
    setEditFailed(false)
    const input: UserInput[] = [...revision.attachments]
    if (hasText) input.unshift({ type: 'text', text: revision.text, text_elements: [] })
    try {
      if (await onEdit(draft, input)) setEdit(null)
      else setEditFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      {!item.pendingSteer && item.steering && <span className="text-ui-sm text-qn-muted">
        {item.steering === 'nextTurn' ? t('引导 · 下一轮') : t('引导 · 当前轮')}
      </span>}
      {visible.length > 0 && (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-2">
          <ImagePreviewGroup>
            {visible.map(({ src, name }, index) => (
              <MessageImage key={index} src={src} label={name}
                previewButtonRef={(button) => {
                  if (button) imagePreviewTriggers.current.set(index, button)
                  else imagePreviewTriggers.current.delete(index)
                }} />
            ))}
          </ImagePreviewGroup>
        </div>
      )}
      {pathAttachments.length > 0 && (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
          {pathAttachments.map(({ path, Icon, name, file }) => {
            const label = <><Icon size={12} className="shrink-0" aria-hidden /> <span className="truncate">{imagePlaceholder(name).slice(1, -1)}</span></>
            const className = 'inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-qn-fg/[0.06] px-2 text-ui-sm text-qn-text'
            const key = `${Icon === ImageIcon ? 'i' : 'f'}-${path}`
            return file ? (
              <LinkMenu key={key} link={file}>
                <button type="button" data-qn-tip={`${name}\n${path}`} aria-label={`${t('打开附件')} ${name}`}
                  className={cn(className, 'hover:bg-qn-hover focus-visible:outline-2 focus-visible:outline-qn-outline-hover')}
                  onClick={file.open}>{label}</button>
              </LinkMenu>
            ) : <span key={key} data-qn-tip={path} className={className}>{label}</span>
          })}
        </div>
      )}
      {edit !== null ? (
        <form
          className="w-full max-w-[80%] rounded-lg bg-qn-elevated px-3 py-2 shadow-(--qn-card-shadow)"
          onSubmit={(event) => {
            event.preventDefault()
            void resend()
          }}
        >
          {quotes.map((quote, index) => (
            <div key={index} className="qn-sent-annotation mb-2 text-[length:var(--qn-chat-font-size,15px)] leading-[1.7]">
              <figure className="qn-sent-source relative pr-8">
                <figcaption className="qn-sent-label"><Quote size={12} aria-hidden />{t('引用原文')}</figcaption>
                <blockquote className="qn-sent-quote whitespace-pre-wrap">{quote.quote}</blockquote>
                <IconButton label={t('删除引用')} size="sm" className="absolute right-1 top-1" disabled={saving}
                  onClick={() => setQuotes((current) => current.filter((_, position) => position !== index))}>
                  <X size={13} />
                </IconButton>
              </figure>
              <label className="qn-sent-comment qn-message-edit block rounded-md">
                <span className="qn-sent-label">{t('评论')}</span>
                <textarea
                  className="block w-full resize-none bg-transparent [field-sizing:content] outline-none placeholder:text-qn-muted"
                  rows={1}
                  value={quote.comment}
                  placeholder={t('添加评论（可选）')}
                  disabled={saving}
                  onChange={(event) => {
                    const comment = event.target.value
                    setQuotes((current) => current.map((entry, position) => position === index ? { ...entry, comment } : entry))
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) setEdit(null)
                  }}
                />
              </label>
            </div>
          ))}
          <RevisionEditor
            autoFocus
            label={t('编辑已发送的消息')}
            className="qn-message-edit rounded-md px-1 font-(family-name:--qn-composer-font-family) text-[length:var(--qn-composer-font-size,15px)] leading-[1.7]"
            value={edit}
            skills={skillTokens}
            disabled={saving}
            onChange={setEdit}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) setEdit(null)
            }}
          />
          {editNote && <div className="px-1 text-ui-sm text-qn-muted">{editNote}</div>}
          {editFailed && <div role="status" className="px-1 text-ui-sm text-qn-warn">{t('发送失败，修改已保留')}</div>}
          <div className="mt-2 flex flex-wrap justify-end gap-1.5 text-ui-sm">
            <button type="button" disabled={saving} className="qn-button-subtle rounded-md px-2.5 py-1 text-ui-sm disabled:opacity-40"
              onClick={() => setEdit(null)}>{t('取消')}</button>
            <button type="submit" disabled={!canSave || saving}
              className="qn-button rounded-md bg-qn-text px-2.5 py-1 text-ui-sm text-qn-bg hover:bg-qn-text/90 disabled:opacity-40">
              {saving ? t('提交中…') : t('重新发送')}
            </button>
          </div>
        </form>
      ) : parts.some(({ kind, text }) => kind !== 'text' || text.trim()) && (
        <div className={cn('max-w-[80%] whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-bubble px-4 py-2.5 font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-text',
          item.sendError && 'ring-1 ring-inset ring-qn-danger/60')}>
          {parts.map((part, index) => {
            if (part.kind === 'text') return <div key={index} className="qn-sent-text">{renderText(part.text)}</div>
            if (part.kind === 'annotation') return (
              <div key={index} className="qn-sent-context qn-sent-annotation">
                <figure className="qn-sent-source">
                  <figcaption className="qn-sent-label"><Quote size={12} aria-hidden />{t('引用原文')}</figcaption>
                  <blockquote className="qn-sent-quote">{renderText(part.quote, true)}</blockquote>
                </figure>
                {part.text && <div className="qn-sent-comment">
                  <div className="qn-sent-label">{t('评论')}</div>
                  <div className="qn-sent-response">{renderText(part.text, true)}</div>
                </div>}
              </div>
            )
            return (
              <div key={index} className="qn-sent-context">
                <blockquote className="qn-sent-quote">{renderText(part.quote, true)}</blockquote>
                {part.text && <div className="qn-sent-response">{renderText(part.text, true)}</div>}
              </div>
            )
          })}
        </div>
      )}
      {item.sendError && (
        <span role="status" className="flex items-center gap-1.5 text-ui-sm text-qn-danger">
          <CircleAlert size={14} aria-hidden />
          {item.sendError === 'unconfirmed' ? t('消息送达未确认') : t('发送失败')}
        </span>
      )}
      {edit === null && (pendingSteerLabel || timestamp || parsed.text.trim() || onEdit || onRewind || continueAction) && (
        <div className="flex h-6 items-center gap-1 text-ui-sm text-qn-muted">
          {pendingSteerLabel && (
            <Tip label={pendingSteerLabel}>
              <span role="status" tabIndex={0} className="inline-flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
                <LoadingIcon size={14} />
                <span className="sr-only">{pendingSteerLabel}</span>
              </span>
            </Tip>
          )}
          {timestamp && (
            <time className="mr-1 tabular-nums" dateTime={timestamp.dateTime}>{timestamp.label}</time>
          )}
          {parsed.text.trim() && (
            <IconButton label={copied ? t('已复制') : t('复制消息')} size="sm" onClick={() => void copyText(parsed.text).then((ok) => {
              setCopied(ok)
              if (ok) window.setTimeout(() => setCopied(false), 1600)
            })}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </IconButton>
          )}
          {onEdit && (
            <IconButton label={t('编辑消息')} size="sm" onClick={() => {
              setEditFailed(false)
              const split = splitDraftQuotes(parsed.text, skills)
              setQuotes(split.quotes)
              setEdit(split.body)
            }}>
              <Pencil size={14} />
            </IconButton>
          )}
          {continueAction && (
            <IconButton label={t('继续')} size="sm" {...continueAction}><Play size={14} aria-hidden /></IconButton>
          )}
          {onRewind && (
            <IconButton label={t('回滚文件到此轮开始前')} size="sm" onClick={onRewind}>
              <RotateCcw size={14} />
            </IconButton>
          )}
        </div>
      )}
    </div>
  )
}
