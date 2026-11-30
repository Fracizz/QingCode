import { useRef, useState } from 'react'
import { Check, Copy, FileText, ImageIcon, Pencil, Play, RotateCcw } from 'lucide-react'
import { attachmentTextPattern, formatSkillText, getLocale, splitComposerTokens, t, type ItemView, type UserInput } from '@qn/codex-client'
import { isAbsolutePath, joinPath } from '../features/files/fileLinks'
import type { LinkContext } from '../features/files'
import { openFile } from '../features/workspace/openers'
import { basename, editUserText, embeddedImageLabel, imagePlaceholder, splitUserText, type SkillRef } from '../lib/attachments'
import { copyText } from '../lib/clipboard'
import { cn } from '../lib/cn'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { useMessageFileContext } from './useMessageFileContext'
import { IconButton } from './ui'

export type ContinueAction = { disabled: boolean; onClick: () => void }

/** 用户消息：右侧灰色气泡，技能随原文显示；图片缩略图与附件标签放在气泡上方。 */
export function UserMessage({ item, attachmentContext, availableSkills, onEdit, editNote, onRewind, continueAction }: {
  item: Extract<ItemView, { kind: 'user' }>
  attachmentContext?: LinkContext
  availableSkills?: readonly SkillRef[]
  /** 从这条消息开始重来：原地回退后发送，或分出新会话发送（editNote 说明）。 */
  onEdit?: (text: string, input: UserInput[]) => Promise<boolean>
  editNote?: string
  onRewind?: () => void
  continueAction?: ContinueAction
}) {
  const [edit, setEdit] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editFailed, setEditFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const currentContext = useMessageFileContext()
  const context = attachmentContext ?? currentContext
  const imagePreviewTriggers = useRef(new Map<number, HTMLButtonElement>())
  const parsed = splitUserText(item.text, item.skills)
  const fileNames = new Map((item.inputExtras ?? []).flatMap((entry) => entry.type === 'mention' ? [[entry.path, entry.name] as const] : []))
  for (const { name, path } of parsed.fileRefs) fileNames.set(path, name)
  const files = [...new Set([...(item.files ?? []), ...parsed.files])]
  const { skills } = parsed
  const skillInputs = item.inputExtras?.filter((entry) => entry.type === 'skill')
  const body = formatSkillText(parsed.text, skills)
  const images = item.images ?? []
  const visible = images.flatMap((src, index) => src.startsWith('data:image/') ? [{ src, name: parsed.images[index] }] : [])
  const named = images.filter((src) => !src.startsWith('data:image/'))
  const fileAction = (path: string) => {
    if (!context) return undefined
    const resolved = isAbsolutePath(path) ? path : context.cwd && path.trim() && !/^[\w+.-]+:/.test(path)
      ? joinPath(context.cwd, path) : null
    return resolved ? () => openFile({ targetId: context.targetId, path: resolved }) : undefined
  }
  const pathAttachments = [
    ...named.map((path) => ({ path, Icon: ImageIcon })),
    ...files.map((path) => ({ path, Icon: FileText })),
  ].map((entry) => ({ ...entry, name: fileNames.get(entry.path) ?? basename(entry.path), open: fileAction(entry.path) }))
  const attachmentLinks = new Map<string, { name: string; open: () => void; image?: boolean }>()
  for (const { name, open } of pathAttachments) {
    if (open && !attachmentLinks.has(`[${name}]`)) attachmentLinks.set(`[${name}]`, { name, open })
  }
  visible.forEach(({ name }, index) => {
    if (name) attachmentLinks.set(`[${name}]`, { name, image: true, open: () => imagePreviewTriggers.current.get(index)?.click() })
  })
  const bodyParts = splitComposerTokens(body, attachmentTextPattern(attachmentLinks.keys()), skills.map((name) => ({ name })))
  const revisedText = edit === null || edit === parsed.text ? item.text : editUserText(item.text, edit, item.skills)
  const hasText = Boolean(revisedText.trim())
  const canSave = Boolean(onEdit) && edit !== null && (hasText || Boolean(item.inputExtras?.length))
  const sentAt = item.sentAt ? new Date(item.sentAt) : null
  const timestamp = sentAt && Number.isFinite(sentAt.getTime()) ? sentAt : null

  const resend = async () => {
    if (!onEdit || edit === null || !canSave || saving) return
    setSaving(true)
    setEditFailed(false)
    const input: UserInput[] = [...(item.inputExtras ?? [])]
    if (hasText) input.unshift({ type: 'text', text: revisedText, text_elements: [] })
    try {
      if (await onEdit(edit, input)) setEdit(null)
      else setEditFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      {item.steering && <span className="text-ui-sm text-qn-muted">
        {item.steering === 'nextTurn' ? t('引导 · 下一轮') : t('引导 · 当前轮')}
      </span>}
      {visible.length > 0 && (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
          <ImagePreviewGroup>
            {visible.map(({ src, name }, index) => (
              <MessageImage key={index} src={src} label={name ? `[${name}]` : embeddedImageLabel(src, index)}
                displayLabel={name ? imagePlaceholder(name) : undefined}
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
          {pathAttachments.map(({ path, Icon, name, open }) => {
            const label = <><Icon size={12} className="shrink-0" aria-hidden /> <span className="truncate">{imagePlaceholder(name).slice(1, -1)}</span></>
            const className = 'inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-qn-fg/[0.06] px-2 text-ui-sm text-qn-text'
            const key = `${Icon === ImageIcon ? 'i' : 'f'}-${path}`
            return open ? (
              <button key={key} type="button" data-qn-tip={`${name}\n${path}`} aria-label={`${t('打开附件')} ${name}`}
                className={cn(className, 'hover:bg-qn-hover focus-visible:outline-2 focus-visible:outline-qn-outline-hover')}
                onClick={open}>{label}</button>
            ) : <span key={key} data-qn-tip={path} className={className}>{label}</span>
          })}
        </div>
      )}
      {edit !== null ? (
        <form
          className="qn-message-edit w-full max-w-[80%] rounded-lg border bg-qn-elevated px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault()
            void resend()
          }}
        >
          <textarea
            autoFocus
            aria-label={t('编辑已发送的消息')}
            className="qn-scroll block min-h-20 w-full resize-y overflow-x-hidden wrap-anywhere bg-transparent px-1 font-(family-name:--qn-composer-font-family) text-[length:var(--qn-composer-font-size,15px)] leading-[1.7] outline-none"
            wrap="soft"
            value={edit}
            disabled={saving}
            onChange={(event) => setEdit(event.target.value)}
            onMouseUp={(event) => {
              // 消息划选层清除选区时也会重置编辑框的光标。
              event.stopPropagation()
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) setEdit(null)
            }}
          />
          {skills.length > 0 && <div className="px-1 text-ui-sm text-qn-brand">{skills.map((name) => '/' + name).join(' ')}</div>}
          {editNote && <div className="px-1 text-ui-sm text-qn-muted">{editNote}</div>}
          {editFailed && <div role="status" className="px-1 text-ui-sm text-qn-warn">{t('发送失败，修改已保留')}</div>}
          <div className="mt-2 flex flex-wrap justify-end gap-1.5 text-ui-sm">
            {/* 两个按钮同为 1px 边框，保证高度一致；取消用描边样式与主按钮区分。 */}
            <button type="button" disabled={saving} className="rounded-md border border-qn-outline px-2.5 py-1 text-qn-text hover:border-qn-outline-hover hover:bg-qn-hover disabled:opacity-40" onClick={() => setEdit(null)}>{t('取消')}</button>
            <button type="submit" disabled={!canSave || saving} className="rounded-md border border-transparent bg-qn-text px-2.5 py-1 text-qn-bg disabled:opacity-40">{saving ? t('提交中…') : editNote ? t('在新分支发送') : t('重新发送')}</button>
          </div>
        </form>
      ) : body.trim() && (
        <div className="max-w-[80%] whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-bubble px-4 py-2.5 font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-text">
          {bodyParts.map(({ text, kind }, index) => {
            if (kind === 'skill') {
              const name = text.slice(1)
              // 历史里有结构化技能时使用发送时的路径；旧记录可按名称匹配当前项目的列表。
              const skill = skillInputs?.find((entry) => entry.name === name) ?? availableSkills?.find((entry) => entry.name === name)
              const open = skill?.path ? fileAction(skill.path) : undefined
              return open ? (
                <button key={index} type="button" data-qn-tip={skill?.path} aria-label={`${t('查看技能')} ${name}`}
                  className="qn-user-skill inline max-w-full text-start hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
                  onClick={open}>{text}</button>
              ) : <code key={index} className="qn-user-skill">{text}</code>
            }
            const link = kind === 'attachment' ? attachmentLinks.get(text) : undefined
            if (link) return (
              <button key={index} type="button" data-qn-tip={link.name}
                aria-label={link.image ? t('预览 {name}', { name: link.name }) : `${t('打开附件')} ${link.name}`}
                aria-haspopup={link.image ? 'dialog' : undefined}
                className="text-left text-qn-text underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
                onClick={link.open}>{imagePlaceholder(link.name)}</button>
            )
            return text
          })}
        </div>
      )}
      {edit === null && (timestamp || parsed.text.trim() || onEdit || onRewind || continueAction) && (
        <div className="flex h-6 items-center gap-1 text-ui-sm text-qn-muted">
          {timestamp && <time className="mr-1" dateTime={timestamp.toISOString()}>{timestamp.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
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
              setEdit(parsed.text)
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
