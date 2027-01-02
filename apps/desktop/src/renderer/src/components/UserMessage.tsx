import { SendModeBadge } from './SendModeBadge'
import { TranslationToggle, useTranslationView } from './ReplyTranslation'
import { TranslationProgress } from './Translation'
import { FindQuote } from './ChatFind'
import { insertNewline } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, CircleAlert, Copy, FileText, History, ImageIcon, Pencil, Play, Quote, Reply, RotateCcw, X } from 'lucide-react'
import { attachmentDraftText, attachmentReferenceText, attachmentTextPattern, editUserMessage, embeddedImageName, formatSentTime, joinDraftQuotes, quoteView, removePlaceholder, sentMessageParts,
  splitComposerTokens, splitSentInlineCode, t, userImageNames,
  userFileReferences, userMessageDraft, type ItemView, type MessageRevisionNote, type UserInput } from '@qn/codex-client'
import { copySentMessage } from '../features/composer/draftClipboard'
import { RevisionEditor } from '../features/composer/RevisionEditor'
import { ImageAttachmentChip } from '../features/composer/ImageAttachmentChip'
import type { ImageSupport } from '../features/composer/images'
import { useMessageRevision, type AddedImage } from '../features/composer/useMessageRevision'
import { readRevisionImages } from '../features/composer/readRevisionImages'
import { useRevisionImages } from '../features/composer/useRevisionImages'
import { isAbsolutePath, joinPath } from '../features/files/fileLinks'
import { coveredBottom, coveredTop } from '../lib/glass'
import type { LinkContext } from '../features/files'
import { LinkMenu } from '../features/files/LinkMenu'
import { SEND_KEY_BINDINGS } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { openFile } from '../features/workspace/openers'
import { basename, imagePlaceholder, splitUserText, type SkillRef } from '../lib/attachments'
import { cn } from '../lib/cn'
import { ImagePreviewGroup } from './ImagePreview'
import { SlowSendNotice } from './SlowSendNotice'
import { LoadingIcon } from './LoadingIcon'
import { MessageImage } from './MessageImage'
import { Tip } from './primitives'
import { useMessageFileContext } from './useMessageFileContext'
import { IconButton } from './ui'

export type ContinueAction = { disabled: boolean; onClick: () => void }
/** input 已含新加的图片；addedImages 另给出文件，供终端聊天上传。 */
export type EditMessage = (text: string, input: UserInput[], removedImages?: readonly number[], addedImages?: readonly AddedImage[]) => Promise<boolean>

/** 用户消息：右侧灰色气泡，技能随原文显示；图片缩略图与附件标签放在气泡上方。 */
export function UserMessage({ item, attachmentContext, availableSkills, onEdit, imageSupport, editNote, revisionScope, stopWaiting, onRewind, onOpenRewindMenu, continueAction, retryAction }: {
  item: Extract<ItemView, { kind: 'user' }>
  attachmentContext?: LinkContext
  availableSkills?: readonly SkillRef[]
  /** 回退原对话后发送修改后的消息。 */
  onEdit?: EditMessage
  /** 编辑时能否粘贴图片。未提供时不接收图片。 */
  imageSupport?: ImageSupport
  editNote?: MessageRevisionNote
  stopWaiting?: () => void
  revisionScope?: string
  onRewind?: () => void
  onOpenRewindMenu?: () => void
  continueAction?: ContinueAction
  /** 发送失败（未写出回车）时原样重发。 */
  retryAction?: ContinueAction
}) {
  const { draft: revisionDraft, begin, cancel, setBody, setQuotes, addImages, submit } = useMessageRevision(revisionScope, item.id)
  const edit = onEdit || revisionDraft?.saving ? revisionDraft : null
  const editing = edit !== null
  const revisionFormRef = useRef<HTMLFormElement>(null)
  const revisionBodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const form = revisionFormRef.current
    const body = revisionBodyRef.current
    const scroll = form?.closest<HTMLElement>('.qn-chat-selection')
    if (!form || !body || !scroll) return
    const focused = form.ownerDocument.activeElement
    if (focused && body.contains(focused) && body.scrollHeight > body.clientHeight) {
      // 引用过长时先在表单内露出已聚焦的正文。
      const offset = focused.getBoundingClientRect().top - body.getBoundingClientRect().top
      if (offset >= body.clientHeight) body.scrollTop += offset
    }
    const reveal = () => {
      if (!scroll.clientHeight || !form.contains(form.ownerDocument.activeElement)) return
      // 只在消息区内滚动刚好够的距离，给正文和操作按钮一起留出位置。
      const box = scroll.getBoundingClientRect().top + scroll.clientTop
      const top = box + coveredTop(scroll)
      const bounds = form.getBoundingClientRect()
      const bottomOffset = bounds.bottom - (box + scroll.clientHeight - coveredBottom(scroll) - 8)
      const offset = bottomOffset > 0 ? bottomOffset : Math.min(0, bounds.top - (top + 8))
      if (offset) scroll.scrollTop += offset
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(form)
    return () => observer.disconnect()
  }, [editing])
  const saving = edit?.saving === true
  const [copied, setCopied] = useState(false)
  const currentContext = useMessageFileContext()
  const context = attachmentContext ?? currentContext
  const imagePreviewTriggers = useRef(new Map<number, HTMLButtonElement>())
  const editPreviewTriggers = useRef(new Map<string, HTMLButtonElement>())
  const parsed = splitUserText(item.text, item.skills, item.images?.length, item.imageNames)
  const translated = item.translation?.text
  const view = useTranslationView(item.text, translated)
  const displayed = view.text === item.text ? parsed : splitUserText(view.text, item.skills, item.images?.length, item.imageNames)
  const files = userFileReferences(item, parsed)
  const { skills } = parsed
  // 开头的技能命令会从正文拆出，复制时要补回。
  const copyable = userMessageDraft(displayed)
  const skillInputs = item.inputExtras?.filter((entry) => entry.type === 'skill')
  const images = item.images ?? []
  const visible = images.flatMap((src, index) => src.startsWith('data:image/')
    ? [{ src, name: parsed.images[index] ?? embeddedImageName(src, index) }] : [])
  const removedImages = edit?.removedImages ?? []
  const named = images.flatMap((path, index) => path.startsWith('data:image/') || removedImages.includes(index)
    ? [] : [{ path, name: parsed.images[index] ?? basename(path) }])
  const fileAction = (path: string) => {
    if (!context) return undefined
    const resolved = isAbsolutePath(path) ? path : context.cwd && path.trim() && !/^[\w+.-]+:/.test(path)
      ? joinPath(context.cwd, path) : null
    return resolved ? { kind: 'file' as const, targetId: context.targetId, path: resolved, open: () => openFile({ targetId: context.targetId, path: resolved }) } : undefined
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
  const answers = view.original ? item.answeredQuestions : item.translation?.answeredQuestions ?? item.answeredQuestions
  const parts = sentMessageParts(displayed.text, displayed.skills, answers)
  const draft = edit === null ? null : joinDraftQuotes(edit.quotes, edit.body, skills)
  const addedImages = edit?.addedImages ?? []
  const revision = draft === null ? null : editUserMessage(item, draft, edit?.removedImages, addedImages)
  const imageNames = userImageNames(item)
  // 原图与新加的图片一起列在编辑框内，表明会随消息重发。只有路径的图片仍显示在上方。
  const editImages: { key: string; index?: number; name: string; dataUrl?: string; size: number; open?: () => void }[] = edit === null ? [] : [
    ...images.flatMap((src, index) => {
      if (removedImages.includes(index)) return []
      const key = `original-${index}`
      const name = imageNames[index]!
      return src.startsWith('data:image/')
        ? [{ key, index, name, dataUrl: src, size: Math.floor((src.length - src.indexOf(',') - 1) * 3 / 4), open: () => editPreviewTriggers.current.get(key)?.click() }]
        : [{ key, index, name, size: 0, open: fileAction(src)?.open }]
    }),
    ...addedImages.map(({ name, dataUrl, file }) => {
      const key = `added-${name}`
      return { key, name, dataUrl, size: file.size, open: () => editPreviewTriggers.current.get(key)?.click() }
    }),
  ]
  const changeBody = (next: string) => {
    if (!edit) return
    // 与输入框一致：删掉最后一个标签，同时移除它代表的图片。
    const gone = editImages.flatMap(({ index, name }) => {
      const label = attachmentReferenceText(name)
      return index !== undefined && edit.body.includes(label) && !next.includes(label) ? [index] : []
    })
    setBody(next, gone.length ? [...removedImages, ...gone] : undefined)
  }
  const { editor: paste } = useRevisionImages({
    addImages, names: imageNames,
    read: imageSupport && ((files) => readRevisionImages(files, imageSupport, editImages.length)),
  })
  const hasText = Boolean(revision?.text.trim())
  const canSave = Boolean(!editNote?.blocked && onEdit && revision && !edit?.readingImages?.length && (hasText || revision.attachments.length))
  const timestamp = formatSentTime(item.sentAt)
  // 中断可能早于正文回显，已受理的普通消息仍保留占位供合并。引导要等实际读取。
  const pendingLabel = item.pending && !item.pendingSteer && !item.sendMode && !item.accepted && !item.sendError
    ? t('正在发送…') : undefined

  const attachmentPattern = attachmentTextPattern(attachmentLinks.keys())
  const skillTokens = skills.map((name) => ({ name }))
  const renderText = (value: string, inlineCode = false) => splitComposerTokens(value, attachmentPattern, skillTokens, true).map(({ text, kind }, index) => {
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
    const input: UserInput[] = [...revision.attachments]
    if (hasText) input.unshift({ type: 'text', text: revision.text, text_elements: [] })
    await submit(() => addedImages.length ? onEdit(draft, input, edit?.removedImages, addedImages)
      : removedImages.length ? onEdit(draft, input, removedImages) : onEdit(draft, input))
  }

  const onRevisionKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return
    const editor = EditorView.findFromDOM(event.currentTarget)
    if (event.nativeEvent.isComposing || event.keyCode === 229 || editor?.composing) {
      // 保留输入法的默认操作，避免 CodeMirror 把确认候选的回车当作换行。
      event.stopPropagation()
      return
    }
    if (event.key === 'Escape') cancel()
    if (event.key !== 'Enter' || event.altKey) return

    const shortcut = `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.shiftKey ? 'Shift+' : ''}Enter`
    const { send, newline } = SEND_KEY_BINDINGS[useSettings.getState().settings.general.sendKey]
    if (shortcut === send) {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) void resend()
    } else if (shortcut === newline && newline === 'Ctrl+Enter') {
      event.preventDefault()
      if (saving) return
      if (editor) insertNewline(editor)
      else if (event.target instanceof HTMLTextAreaElement) {
        const area = event.target
        area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
        changeBody(area.value)
      }
    }
  }

  return (
    <div className="group/msg flex flex-col items-end gap-1">
      <SendModeBadge item={item} waiting={!!stopWaiting} />
      {!editing && visible.length > 0 && (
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
          ref={revisionFormRef}
          data-chat-revision=""
          className="flex max-h-[calc(100cqh-1rem)] w-full max-w-[80%] flex-col rounded-lg bg-qn-elevated px-3 py-2 shadow-(--qn-card-shadow)"
          onSubmit={(event) => {
            event.preventDefault()
            void resend()
          }}
        >
          <div ref={revisionBodyRef} className="qn-scroll min-h-0 overflow-y-auto overscroll-contain p-1">
            {edit.quotes.map((quote, index) => ({ quote, index, view: quoteView(quote.quote) })).map(({ quote, index, view }) => (
              <div key={index} className="qn-sent-annotation mb-2 text-[length:var(--qn-chat-font-size,15px)] leading-[1.7]">
                <figure className="qn-sent-source relative pr-8">
                  <figcaption className="qn-sent-label">{view.reply ? <Reply size={12} aria-hidden /> : <Quote size={12} aria-hidden />}{view.label}</figcaption>
                  <blockquote className="qn-sent-quote whitespace-pre-wrap">{view.text}</blockquote>
                  <IconButton label={t('删除引用')} size="sm" className="absolute right-1 top-1" disabled={saving}
                    onClick={() => setQuotes((current) => current.filter((_, position) => position !== index))}>
                    <X size={14} />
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
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing) cancel()
                    }}
                  />
                </label>
              </div>
            ))}
            {editImages.some(({ dataUrl }) => dataUrl) && <ImagePreviewGroup>
              <div className="mb-2 flex flex-wrap gap-2 px-1 pt-1.5">
                {editImages.map(({ key, index, name, dataUrl, size }) => dataUrl && (
                  <ImageAttachmentChip key={key} item={{ id: key, kind: 'image', name, size, dataUrl }}
                    onRemove={() => {
                      if (!saving) setBody(removePlaceholder(attachmentDraftText(edit.body, [{ name }]), name),
                        index === undefined ? undefined : [...removedImages, index])
                    }}
                    previewButtonRef={(button) => {
                      if (button) editPreviewTriggers.current.set(key, button)
                      else editPreviewTriggers.current.delete(key)
                    }} />
                ))}
              </div>
            </ImagePreviewGroup>}
            <RevisionEditor
              autoFocus
              paste={paste}
              images={editImages.map(({ name, open }) => ({ name, label: t('预览 {name}', { name }), open }))}
              label={t('编辑已发送的消息')}
              className="qn-message-edit rounded-md px-1 font-(family-name:--qn-composer-font-family) text-[length:var(--qn-composer-font-size,15px)] leading-[1.7]"
              value={edit.body}
              skills={skillTokens}
              disabled={saving}
              onChange={changeBody}
              onKeyDownCapture={onRevisionKeyDown}
            />
            {editNote && <div className="px-1 text-ui-sm text-qn-muted" role="status">{editNote.text}</div>}
            {edit.readingImages?.length ? <div role="status" className="px-1 text-ui-sm text-qn-muted">{t('正在读取图片…')}</div>
              : edit.imageProblem && <div role="status" className="px-1 text-ui-sm text-qn-warn">{edit.imageProblem}</div>}
            {edit.failed && <div role="status" className="px-1 text-ui-sm text-qn-warn">{t('发送失败，修改已保留')}</div>}
          </div>
          <div className="mt-2 flex shrink-0 flex-wrap justify-end gap-1.5 text-ui-sm">
            {onOpenRewindMenu && <button type="button" disabled={saving} onClick={onOpenRewindMenu}
              className="qn-button-subtle qn-button-sm mr-auto inline-flex items-center gap-1"
              data-qn-tip={t('在终端选择历史消息和恢复范围。恢复代码会修改工作目录中的文件。')}>
              <RotateCcw size={14} aria-hidden />{t('打开回退菜单')}
            </button>}
            <button type="button" disabled={saving} className="qn-button-subtle qn-button-sm"
              onClick={cancel}>{t('取消')}</button>
            <button type="submit" disabled={!canSave || saving}
              className="qn-button qn-button-sm">
              {saving ? t('提交中…') : t('重新发送')}
            </button>
          </div>
        </form>
      ) : parts.some(({ kind, text }) => kind !== 'text' || text.trim()) && (
        <div className="qn-user-bubble max-w-[80%] whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-bubble px-4 py-2.5 font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-text"
          data-send-error={item.sendError}>
          {parts.map((part, index) => {
            if (part.kind === 'text') return <div key={index} className="qn-sent-text">{renderText(part.text)}</div>
            const view = quoteView(part.quote)
            if (part.kind === 'annotation') return (
              <div key={index} className="qn-sent-context qn-sent-annotation">
                <figure className="qn-sent-source">
                  <figcaption className="qn-sent-label">{view.reply ? <Reply size={12} aria-hidden /> : <Quote size={12} aria-hidden />}{view.label}<FindQuote before={item.id} text={view.source} /></figcaption>
                  <blockquote className="qn-sent-quote">{renderText(view.text, true)}</blockquote>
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
        <span className="flex items-center gap-1.5 text-ui-sm text-qn-danger">
          <span role="status" className="flex items-center gap-1.5">
            <CircleAlert size={14} aria-hidden />
            {item.sendError === 'unconfirmed' ? t('消息送达未确认') : t('发送失败')}
          </span>
          {retryAction && (
            <button type="button" disabled={retryAction.disabled} onClick={retryAction.onClick}
              className="qn-press inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40">
              <RotateCcw size={14} aria-hidden />{t('重新发送')}
            </button>
          )}
        </span>
      )}
      {edit === null && (stopWaiting || pendingLabel || item.translatingSince !== undefined || timestamp || copyable.trim() || visible.length > 0 || translated || onEdit || onRewind || onOpenRewindMenu || continueAction) && (
        // Keep the translation control visible while the message awaits its echo.
        <div className={cn('-mt-1 mb-(--qn-message-actions-overlap,0px) flex h-6 items-center gap-1 text-ui-sm text-qn-muted', !stopWaiting && item.translatingSince === undefined && !pendingLabel && !(item.pending && translated) && !continueAction && !copied &&
          'opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100 has-[[aria-expanded=true]]:opacity-100')}>
          {stopWaiting ? <SlowSendNotice stop={stopWaiting} /> : item.translatingSince !== undefined ? <TranslationProgress since={item.translatingSince} /> : pendingLabel && (
            <Tip label={pendingLabel}>
              <span role="status" tabIndex={0} className="inline-flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
                <LoadingIcon size={14} />
                <span className="sr-only">{pendingLabel}</span>
              </span>
            </Tip>
          )}
          {timestamp && (
            <time className="mr-1 tabular-nums" dateTime={timestamp.dateTime}>{timestamp.label}</time>
          )}
          {(copyable.trim() || visible.length > 0) && (
            <IconButton label={copied ? t('已复制') : t('复制消息')} size="sm" onClick={() => void copySentMessage(context?.targetId ?? '', copyable, visible).then((ok) => {
              setCopied(ok)
              if (ok) window.setTimeout(() => setCopied(false), 1600)
            })}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </IconButton>
          )}
          {translated && <TranslationToggle original={view.original} toggle={view.toggle} />}
          {onEdit && (
            <IconButton label={t('编辑消息')} size="sm" onClick={() => begin(parsed.text, skills)}>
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
          {onOpenRewindMenu && (
            // 工作区快照只恢复文件，CLI 菜单还可恢复对话。
            <IconButton label={t('打开回退菜单')} size="sm" onClick={onOpenRewindMenu} tooltip={false}
              data-qn-tip={t('在终端选择历史消息和恢复范围。恢复代码会修改工作目录中的文件。')}>
              <History size={14} />
            </IconButton>
          )}
        </div>
      )}
    </div>
  )
}
