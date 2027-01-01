import { SendModeBadge } from '../../../../desktop/src/renderer/src/components/SendModeBadge'
import { TranslationToggle, useTranslationView } from '../../../../desktop/src/renderer/src/components/ReplyTranslation'
import { TranslationProgress } from '../../../../desktop/src/renderer/src/components/Translation'
import { FindQuote } from '../../../../desktop/src/renderer/src/components/ChatFind'
import { RevisionEditor } from '../../../../desktop/src/renderer/src/features/composer/RevisionEditor'
import { imageFile } from '../../../../desktop/src/renderer/src/features/composer/draftClipboard'
import type { ImageSupport } from '../../../../desktop/src/renderer/src/features/composer/images'
import { useMessageRevision, type AddedImage, type AddedImages } from '../../../../desktop/src/renderer/src/features/composer/useMessageRevision'
import { useRevisionImages } from '../../../../desktop/src/renderer/src/features/composer/useRevisionImages'
import { CircleAlert, FileText, ImageIcon, Pencil, Play, Quote, Reply, RotateCcw, X } from 'lucide-react'
import { useContext, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { attachmentDraftText, attachmentReferenceText, attachmentTextPattern, editUserMessage, embeddedImageName, formatSentTime, imagePlaceholder, joinDraftQuotes, quoteView, removePlaceholder,
  sentMessageParts, splitComposerTokens, splitSentInlineCode, splitUserText, t, userFileReferences, userImageNames, userMessageDraft,
  type ItemView, type MessageRevisionNote, type UserInput } from '@qn/codex-client'
import { prepareBrowserImages } from '../browserImages'
import { attachmentBytes, IMAGE_BYTES, MAX_IMAGES } from '../composerLogic'
import { fileTransferHandlers } from '../fileTransfer'
import { useMobilePreferences } from '../mobilePreferences'
import { basename, isAbsolutePath, isImagePath, parseFileHref, resolvePath } from '../fileLinks'
import { ComposerImages } from './ComposerImages'
import { ImagePreviewGroup } from './ImageThumbnail'
import type { PopupAnchor } from '../popup'
import { useHold } from './HoldMenu'
import { MessageActions, MessageCopyButton } from './MessageActions'
import { canPreviewMessageImage, FileActionsContext, MessageImage } from './MessageMarkdown'
import { Button, Dialog, LoadingIcon } from './ui'

export type Resend = (text: string, attachments: UserInput[], removedImages?: readonly number[],
  addedImages?: readonly AddedImage[]) => Promise<boolean>
export type ContinueAction = { disabled: boolean; onClick: () => void }

/** 用户消息超过 8 行或 600 字时折叠（参考 Orca 手机版），粘贴的大段日志不再占满屏幕。 */
export function isLongUserText(text: string): boolean {
  return text.length > 600 || text.split('\n').length > 8
}

/** 编辑时粘贴或拖入的图片，与输入框同一套压缩和额度。 */
async function readAddedImages(files: File[], support: ImageSupport, count: number, bytes: number): Promise<AddedImages> {
  if (!support.allowed) return { images: [], problem: support.reason ?? t('当前模型不支持图片') }
  const { images, overLimit, heifUnsupported, skipped } = await prepareBrowserImages(files, {
    maxCount: MAX_IMAGES - count, maxBytes: IMAGE_BYTES - bytes,
    compression: useMobilePreferences.getState().imageCompression, signal: new AbortController().signal,
  })
  const problem = [
    overLimit > 0 && t('一条消息最多 {max} 张图片，已忽略多出的 {count} 张', { max: MAX_IMAGES, count: overLimit }),
    heifUnsupported > 0 && t('有 {count} 张 HEIF 照片无法添加，请在浏览器中选择 JPEG 或 PNG', { count: heifUnsupported }),
    skipped > 0 && t('有 {count} 张图片无法添加，请检查图片格式或选择较小的图片', { count: skipped }),
  ].filter(Boolean).join(' ')
  return {
    images: images.flatMap(({ name, dataUrl }) => {
      const file = imageFile(dataUrl, name)
      return file ? [{ name, dataUrl, file }] : []
    }),
    problem: problem || undefined,
  }
}

export function UserMessage({ item, onQuote, onResend, imageSupport, onOpenRewindMenu, resendNote, revisionScope, submission, continueAction, retryAction }: {
  item: Extract<ItemView, { kind: 'user' }>
  onQuote?: (text: string) => void
  onResend?: Resend
  /** 编辑时能否粘贴图片。未提供时不接收图片。 */
  imageSupport?: ImageSupport
  onOpenRewindMenu?: () => void
  resendNote?: MessageRevisionNote
  revisionScope?: string
  submission?: { onCancel?: () => void; stopWaiting?: () => void }
  continueAction?: ContinueAction
  /** 发送失败（未写出回车）时原样重发。 */
  retryAction?: ContinueAction
}) {
  const [expanded, setExpanded] = useState(false)
  const { draft: revisionDraft, begin, cancel, setBody, setQuotes, addImages, submit } = useMessageRevision(revisionScope, item.id)
  const edit = onResend || revisionDraft?.saving ? revisionDraft : null
  const saving = edit?.saving === true
  const [menu, setMenu] = useState<PopupAnchor | null>(null)
  const bubble = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [selecting, setSelecting] = useState(false)
  useHold(bubble, setMenu)
  useEffect(() => {
    if (!selecting) return
    const check = () => { if (!window.getSelection()?.toString()) setSelecting(false) }
    document.addEventListener('selectionchange', check)
    return () => document.removeEventListener('selectionchange', check)
  }, [selecting])
  const translated = item.translation?.text
  const view = useTranslationView(item.text, translated)
  const fileActions = useContext(FileActionsContext)
  const imagePreviewTriggers = useRef(new Map<number, HTMLButtonElement>())
  const editPreviewTriggers = useRef(new Map<string, HTMLButtonElement>())
  const parsed = splitUserText(item.text, item.skills, item.images?.length, item.imageNames)
  const displayed = view.text === item.text ? parsed : splitUserText(view.text, item.skills, item.images?.length, item.imageNames)
  const timestamp = formatSentTime(item.sentAt)
  const body = userMessageDraft(displayed)
  const files = userFileReferences(item, parsed)
  const attachmentLinks = new Map<string, { name: string; Icon: typeof ImageIcon; open?: () => void; preview?: boolean; imageIndex?: number }>()
  const inlineOnlyImages = new Set<number>()
  for (const { name, path } of files) {
    const token = attachmentReferenceText(name)
    if (attachmentLinks.has(token)) continue
    const canOpen = fileActions && (isAbsolutePath(path) || (fileActions.cwd && path.trim() && !/^[\w+.-]+:/.test(path)))
    const open = canOpen ? () => fileActions.openFile({ path: resolvePath(path, fileActions.cwd) }) : undefined
    attachmentLinks.set(token, { name, Icon: FileText, open })
  }
  const images = (item.images ?? []).map((src, index) => {
    const preview = canPreviewMessageImage(src)
    const name = parsed.images[index] ?? (src.startsWith('data:image/') ? embeddedImageName(src, index) : basename(src))
    const location = !preview && fileActions ? parseFileHref(src, fileActions.cwd) : null
    const open = preview ? () => imagePreviewTriggers.current.get(index)?.click()
      : fileActions && location && isImagePath(location.path) ? () => fileActions.openFile(location) : undefined
    if (name) attachmentLinks.set(attachmentReferenceText(name), { name, Icon: ImageIcon, open, preview, imageIndex: index })
    return { src, name, preview, alt: parsed.images[index] ?? t('附件图片 {index}', { index: index + 1 }) }
  })
  const answers = view.original ? item.answeredQuestions : item.translation?.answeredQuestions ?? item.answeredQuestions
  const parts = sentMessageParts(displayed.text, displayed.skills, answers)
  const hasBody = Boolean(body)
  const long = isLongUserText(body)
  const attachments = item.inputExtras ?? []
  const revision = edit === null ? null : editUserMessage(item, joinDraftQuotes(edit.quotes, edit.body, parsed.skills), edit.removedImages, edit.addedImages)
  const addedImages = edit?.addedImages ?? []
  const { addFiles, editor } = useRevisionImages({
    addImages, names: userImageNames(item),
    read: imageSupport && ((files) => {
      const kept = (revision?.attachments ?? []).flatMap((entry) => entry.type === 'image' && 'url' in entry && entry.url.startsWith('data:')
        ? [{ name: '', mime: '', dataUrl: entry.url }] : [])
      return readAddedImages(files, imageSupport, editImages.length, attachmentBytes(kept))
    }),
  })
  const localImage = (revision?.attachments ?? attachments).some((item) => item.type === 'localImage')
  // 与电脑版一致：不改内容也能提交，即原样重新发送。
  const canSave = Boolean(!resendNote?.blocked && onResend && revision && !localImage && !edit?.readingImages?.length && (revision.text.trim() || revision.attachments.length))
  const removedImages = edit?.removedImages ?? []
  const editImages: { index?: number; name: string; preview?: string }[] = [
    ...images.flatMap(({ src, name, preview }, index) => removedImages.includes(index) ? []
      : [{ index, name: name || t('附件图片 {index}', { index: index + 1 }), preview: preview ? src : undefined }]),
    ...addedImages.map(({ name, dataUrl }) => ({ name, preview: dataUrl })),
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
  const startEdit = onResend ? () => begin(parsed.text, parsed.skills) : undefined

  const attachmentPattern = attachmentTextPattern(attachmentLinks.keys())
  const skillTokens = parsed.skills.map((name) => ({ name }))
  const renderText = (value: string, inlineCode = false) => splitComposerTokens(value, attachmentPattern, skillTokens, true).map(({ text, kind }, index) => {
    if (kind === 'skill') {
      const name = text.slice(1)
      const skill = attachments.find((entry) => entry.type === 'skill' && entry.name === name)
      const path = (skill?.type === 'skill' && skill.path) || fileActions?.skillPath?.(name)
      return fileActions && path
        ? <button key={index} type="button" className="qn-user-skill" aria-label={`${t('查看技能')} ${name}`}
            onClick={() => fileActions.openFile({ path })}>{text}</button>
        : <code key={index} className="qn-user-skill">{text}</code>
    }
    const link = kind === 'attachment' ? attachmentLinks.get(text) : undefined
    if (link) {
      // 只有路径时，行内标签已展示文件名。内嵌图片仍需缩略图来打开和切换预览。
      if (link.imageIndex !== undefined && !link.preview) inlineOnlyImages.add(link.imageIndex)
      const displayName = imagePlaceholder(link.name).slice(1, -1)
      const tooltip = displayName === text.slice(1, -1) ? undefined : link.name
      const label = <><link.Icon className="qn-reference-icon" aria-hidden />{displayName}</>
      return link.open ? (
        <button key={index} type="button" className="qn-user-attachment" title={tooltip}
          aria-label={link.Icon === ImageIcon ? t('查看图片：{alt}', { alt: link.name }) : `${t('打开附件')} ${link.name}`}
          aria-haspopup={link.preview ? 'dialog' : undefined} onClick={link.open}>{label}</button>
      ) : <span key={index} className="qn-user-attachment" title={tooltip}>{label}</span>
    }
    return inlineCode
      ? splitSentInlineCode(text).map((part, position) => part.code ? <code key={position} className="qn-inline-code">{part.text}</code> : part.text)
      : text
  })

  // Holding the bubble opens the menu, so the menu offers the text selection that a hold would normally start.
  function selectText() {
    flushSync(() => { setSelecting(true); setExpanded(true) })
    if (content.current) window.getSelection()?.selectAllChildren(content.current)
  }

  async function resend() {
    if (!onResend || !revision || !canSave) return
    await submit(() => addedImages.length ? onResend(revision.text, revision.attachments, removedImages, addedImages)
      : removedImages.length ? onResend(revision.text, revision.attachments, removedImages)
      : onResend(revision.text, revision.attachments))
  }

  return (
    <div className="qn-user-message">
      <div className="flex flex-col items-end">
      <SendModeBadge item={item} mobile waiting={!!submission?.stopWaiting} />
      {/* 长按气泡或右键打开操作，已有选区时交给系统的文本菜单。 */}
      <div ref={bubble} className="qn-user-bubble" data-send-error={item.sendError} data-selecting={selecting || undefined} onContextMenu={(event) => {
        // A touch hold is handled above and has already cancelled this event.
        if (event.defaultPrevented || window.getSelection()?.toString().trim()) return
        event.preventDefault()
        setMenu({ element: event.currentTarget, x: event.clientX, y: event.clientY })
      }}>
        {files.length > 0 && <div className={`flex flex-wrap gap-1.5${hasBody ? ' mb-1' : ''}`}>
          {files.map(({ path, name }) => (
            <span key={`f-${path}`} title={path} className="inline-flex max-w-full items-center gap-1 rounded-md bg-qn-bg px-2 text-xs leading-6 text-qn-muted">
              <FileText size={12} className="shrink-0" aria-hidden /> <span className="truncate">{name}</span>
            </span>
          ))}
        </div>}
        {hasBody && <div ref={content} className={`whitespace-pre-wrap break-words${long && !expanded ? ' line-clamp-8' : ''}`}>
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
        </div>}
        {long && (
          <button type="button" className="qn-fold-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            {expanded ? t('收起') : t('展开全文')}
          </button>
        )}
        {images.length > inlineOnlyImages.size && <div className="mt-1 flex flex-wrap gap-2">
          <ImagePreviewGroup>
            {images.map(({ src, alt }, index) => !inlineOnlyImages.has(index) && <MessageImage key={index} src={src} alt={alt} buttonRef={(button) => {
              if (button) imagePreviewTriggers.current.set(index, button)
              else imagePreviewTriggers.current.delete(index)
            }} />)}
          </ImagePreviewGroup>
        </div>}
      </div>
      {item.sendError && (
        <span className="mt-1 flex items-center gap-1.5 text-xs text-qn-danger">
          <span role="status" className="flex items-center gap-1.5">
            <CircleAlert size={14} aria-hidden />
            {item.sendError === 'unconfirmed' ? t('消息送达未确认') : t('发送失败')}
          </span>
          {retryAction && (
            <Button variant="ghost" className="qn-user-action qn-send-retry" {...retryAction}>
              <RotateCcw size={14} aria-hidden />{t('重新发送')}
            </Button>
          )}
        </span>
      )}
      </div>
      {/* 与电脑版一致：气泡下常驻发送时间、复制、编辑；能否编辑由会话状态决定（运行中不可改）。长按仍打开完整菜单。 */}
      {(submission || item.translatingSince !== undefined || timestamp || body.trim() || translated || startEdit || continueAction) && (
        <div className="qn-user-actions">
          {submission?.stopWaiting ? <>
            <span role="status" className="inline-flex items-center gap-1.5 text-xs text-qn-muted">
              <LoadingIcon size={12} />{t('等待确认…')}
            </span>
            <Button variant="ghost" className="qn-user-action" onClick={submission.stopWaiting}>{t('停止等待')}</Button>
          </> : item.translatingSince !== undefined ? <TranslationProgress since={item.translatingSince} /> : submission && !item.pendingSteer && !item.sendMode && <span role="status" aria-label={t('发送中')} className="my-1 mr-2 text-qn-muted">
            <LoadingIcon size={12} />
          </span>}
          {timestamp && <time className="qn-user-time" dateTime={timestamp.dateTime}>{timestamp.label}</time>}
          {body.trim() && <MessageCopyButton text={body} label={t('复制消息')} className="qn-user-action" />}
          {translated && !edit && <TranslationToggle original={view.original} toggle={view.toggle} mobile className="qn-user-action" />}
          {startEdit && (
            <Button variant="ghost" className="qn-icon-button qn-user-action" aria-label={t('编辑消息')} onClick={startEdit}>
              <Pencil size={15} aria-hidden />
            </Button>
          )}
          {submission?.onCancel && !submission.stopWaiting && (
            <Button variant="ghost" className="qn-user-action" onClick={submission.onCancel}>{t('取消发送')}</Button>
          )}
          {continueAction && (
            <Button variant="ghost" className="qn-user-action qn-turn-continue" {...continueAction}>
              <Play size={15} aria-hidden />{t('继续')}
            </Button>
          )}
        </div>
      )}
      <MessageActions text={view.text} onQuote={onQuote} held={{ anchor: menu, onClose: () => setMenu(null) }} onEdit={startEdit}
        onSelectText={hasBody ? selectText : undefined} />
      {edit !== null && (
        <Dialog title={t('编辑并重发')} onClose={cancel}>
          <form onSubmit={(event) => { event.preventDefault(); void resend() }}>
            {edit.quotes.map((quote, index) => ({ quote, index, view: quoteView(quote.quote) })).map(({ quote, index, view }) => (
              <div key={index} className="qn-sent-annotation mb-2 text-compact">
                <figure className="qn-sent-source relative pr-9">
                  <figcaption className="qn-sent-label">{view.reply ? <Reply size={12} aria-hidden /> : <Quote size={12} aria-hidden />}{view.label}</figcaption>
                  <blockquote className="qn-sent-quote whitespace-pre-wrap break-words">{view.text}</blockquote>
                  <Button variant="ghost" className="qn-icon-button absolute right-0 top-0" aria-label={t('删除引用')} disabled={saving}
                    onClick={() => setQuotes((current) => current.filter((_, position) => position !== index))}>
                    <X size={15} aria-hidden />
                  </Button>
                </figure>
                <label className="qn-sent-comment block">
                  <span className="qn-sent-label">{t('评论')}</span>
                  <textarea className="qn-input block w-full resize-none [field-sizing:content]" rows={1} value={quote.comment}
                    placeholder={t('添加评论（可选）')} disabled={saving}
                    onChange={(event) => {
                      const comment = event.target.value
                      setQuotes((current) => current.map((entry, position) => position === index ? { ...entry, comment } : entry))
                    }} />
                </label>
              </div>
            ))}
            {editImages.length > 0 && <div className="mb-2">
              <ComposerImages triggers={editPreviewTriggers} disabled={saving} images={editImages.map(({ index, name, preview }) => ({
                key: index ?? name, name, preview, removeLabel: t('移除图片 {name}', { name }),
                remove: () => setBody(removePlaceholder(attachmentDraftText(edit.body, [{ name }]), name), index === undefined ? undefined : [...removedImages, index]),
              }))} />
            </div>}
            <div {...fileTransferHandlers(imageSupport && !saving ? addFiles : undefined)}><RevisionEditor paste={{ area: editor.area, caret: editor.caret }} images={editImages.map(({ name, preview }) => ({
              name, label: t('查看图片：{alt}', { alt: name }), open: preview ? () => editPreviewTriggers.current.get(name)?.click() : undefined,
            }))} className="qn-input" label={t('修改消息')} value={edit.body} skills={skillTokens}
              disabled={saving} onChange={changeBody} /></div>
            {edit.readingImages?.length ? <p className="mt-2 text-xs text-qn-muted" role="status">{t('正在读取图片…')}</p>
              : edit.imageProblem && <p className="mt-2 text-xs text-qn-warn" role="status">{edit.imageProblem}</p>}
            {resendNote && <p className="mt-2 text-xs text-qn-muted" role="status">{resendNote.text}</p>}
            {localImage && <p className="mt-2 text-xs text-qn-warn">{t('此消息含目标机本地图片，请在电脑上重发。')}</p>}
            {edit.failed && <p className="mt-2 text-xs text-qn-warn" role="status">{t('发送失败，修改已保留。')}</p>}
            <Button type="submit" variant="primary" className="mt-3 w-full" disabled={!canSave || saving}>
              {saving ? t('提交中…') : t('重新发送')}
            </Button>
          </form>
          {onOpenRewindMenu && <div className="mt-3 border-t border-qn-divider pt-3">
            <Button className="w-full" disabled={saving} onClick={onOpenRewindMenu}>
              <RotateCcw size={16} aria-hidden />{t('打开回退菜单')}
            </Button>
            <p className="mt-2 text-xs text-qn-muted">{t('在终端选择历史消息和恢复范围。恢复代码会修改工作目录中的文件。')}</p>
          </div>}
        </Dialog>
      )}
    </div>
  )
}
