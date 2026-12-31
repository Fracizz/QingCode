import { call } from '../lib/backend'
import { onServerEvt } from '../features/workspace/serverCall'
import { TranslationButton } from './Translation'
import { Modal } from './ui'
import { useAtomicComposer } from '../features/composer/atomicComposer'
import { useStopSendGuard } from '../features/composer/useStopSendGuard'
import { useImperativeHandle, useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { AGENT_CAPABILITIES, interruptTurnIdOf, resolveAccessMode, t, translateMessage, type PiExtensionUi, type SessionAccessSelection } from '@qn/codex-client'
import { ArrowUp, CalendarClock, FileText, FoldVertical, Image as ImageIcon, ImageOff, ImagePlus, ListTodo, Paperclip, Play, ShieldAlert, ShieldOff, Trash2, X } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import type { AgentKind } from '../../../shared/backendApi'
import { agentPlaceholder, sessionKey } from '../lib/agents'
import { imagePlaceholder, type Attachment } from '../lib/attachments'
import { openSettings } from '../features/settings/dialogState'
import { isWebWorkbench } from '../lib/webWorkbench'
import { useSetting } from '../features/settings/settingsStore'
import { AccessModePicker } from '../features/access/AccessModePicker'
import { ProjectTrustButton } from '../features/access/ProjectTrustButton'
import { accessKey, getAccessSelection, planReturnSelection, type AccessAddress } from '../features/access/accessModel'
import { useCwdUntrusted } from '../store/projectTrust'
import { MentionMenu } from '../features/composer'
import { ComposerResize } from '../features/composer/ComposerResize'
import { DESKTOP_COMPOSER_MIN_HEIGHT, SIDE_COMPOSER_MIN_HEIGHT } from '../features/composer/composerHeight'
import { ComposerShortcutBar } from '../features/composer/ComposerShortcutBar'
import type { ComposerShortcut } from '../features/composer/shortcuts'
import { openFile } from '../features/workspace/openers'
import { pendingSendKey, useCodex } from '../store/codex'
import { draftTranslationKey, threadCwd } from '../store/codexState'
import { useUi } from '../store/ui'
import { cn } from '../lib/cn'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import type { SendMode } from '../store/codex'
import { ImagePreviewGroup } from './ImagePreview'
import { LoadingIcon } from './LoadingIcon'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator, Tip } from './primitives'
import { ErrorNote, IconButton } from './ui'
import { AttachmentChip } from './ComposerAttachmentChip'
import { SlashMenu } from './ComposerSlashMenu'
import type { ContinueAction } from './UserMessage'
import { useComposerEditor, type AttachmentProps, type QueuedEditActions, type SlashProps, type TerminalScope } from './useComposerEditor'

const TEXT_LAYOUT = 'whitespace-pre-wrap wrap-anywhere px-(--qn-composer-padding-inline) pt-3.5 font-(family-name:--qn-composer-font-family) text-[length:var(--qn-composer-font-size,15px)] leading-[1.7]'

function composerFileDragTarget({ target, currentTarget, dataTransfer }: DragEvent<HTMLDivElement>) {
  // React 会转发浮层事件，拖放只接受实际位于输入框内的元素。
  return target instanceof Element && currentTarget.contains(target) && dataTransfer.types.includes('Files') ? target : null
}

const COMPOSER_MIN_HEIGHT = { composerHeight: DESKTOP_COMPOSER_MIN_HEIGHT, sideComposerHeight: SIDE_COMPOSER_MIN_HEIGHT }

/** 单独订阅高度，拖动时不重绘整个输入框。 */
function DesktopComposerResize({ heightKey, onChange }: {
  heightKey: 'composerHeight' | 'sideComposerHeight'
  onChange: (height: number | null) => void
}) {
  const height = useUi((s) => s[heightKey])
  return <ComposerResize height={height} min={COMPOSER_MIN_HEIGHT[heightKey]} onChange={onChange} />
}

/**
 * 输入框底部左侧放会话设置，右侧放上下文用量、附件和发送操作。
 * 支持粘贴/拖入图片与文件；行首输入 `/` 弹出命令与技能菜单，输入 `@` 搜索并引用项目文件。卡片下方一行放环境信息。
 */
export function Composer({
  onSend,
  onScheduleSend,
  onInterrupt,
  continueAction,
  running,
  sending,
  disabled,
  error,
  onClearError,
  value,
  onChange,
  agent,
  capabilities,
  toolsDisabled = false,
  annotationCount = 0,
  onProjectQuote,
  projectQuoteKey,
  onQueuedEditFileReference,
  compact = false,
  sideScope,
  terminalScope,
  compacting = false,
  compactionStarting = false,
  steerBlocked = false,
  contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default,
  context,
  placeholder,
  autoFocus,
  inputRef,
  submitRef,
  leading,
  model,
  trailing,
  footer,
  piExtensionUi,
  attach,
  slash,
  shortcuts,
  promptSuggestion,
  suggestionBoundaryRef,
  queuedEdit,
}: {
  onSend: (text: string, mode: SendMode) => void | Promise<boolean>
  onScheduleSend?: () => void
  onInterrupt: () => void | Promise<void>
  /** 上一轮被停止时，输入框为空的发送键改为继续。 */
  continueAction?: ContinueAction
  running: boolean
  sending: boolean
  compacting?: boolean
  /** 手动压缩已发起、轮次事件还没到：此时发送一律排队。 */
  compactionStarting?: boolean
  /** 当前一轮不能引导（Agent 不支持、压缩或审查中、轮次未就绪），引导按排队处理。 */
  steerBlocked?: boolean
  disabled?: boolean
  error: string | null
  onClearError: () => void
  value: string
  onChange: (value: string) => void
  agent: AgentKind
  /** codex.open 的能力字段；pi 为 { approvals: false }，未透传时按 agent 兜底。 */
  toolsDisabled?: boolean
  capabilities?: { approvals?: boolean; rateLimits?: boolean } | null
  annotationCount?: number
  onProjectQuote?: (quote: string, comment?: string) => void
  projectQuoteKey?: string
  onQueuedEditFileReference?: (reference: string) => void
  compact?: boolean
  /** 终端只复用编辑器，目标、停止操作和附件由当前 PTY 提供。 */
  terminalScope?: TerminalScope
  sideScope?: { key: string; targetId: string; cwd: string | null; threadId: string | null; draftAccess?: SessionAccessSelection }
  contentWidthClassName?: string
  context?: ReactNode
  piExtensionUi?: PiExtensionUi
  placeholder?: string
  autoFocus?: boolean
  inputRef?: RefObject<HTMLTextAreaElement | null>
  /** Lets the reading area submit the draft with the same checks and send mode as the send button. */
  submitRef?: RefObject<(() => void) | null>
  leading?: ReactNode
  model?: ReactNode
  trailing?: ReactNode
  footer?: ReactNode
  attach?: AttachmentProps
  slash?: SlashProps
  shortcuts?: { entries: readonly ComposerShortcut[]; sendBlocked: boolean; queued: boolean }
  promptSuggestion?: string
  suggestionBoundaryRef: RefObject<HTMLDivElement | null>
  queuedEdit?: QueuedEditActions
}) {
  const fontSize = useSetting((settings) => settings.general.composerFontSize)
  const heightKey = compact ? 'sideComposerHeight' : 'composerHeight'
  const resized = useUi((s) => s[heightKey] !== null)
  const setHeight = (height: number | null) => useUi.getState().setComposerHeight(heightKey, height)
  const fontFamily = useSetting((settings) => settings.general.composerFontFamily)
  // `@` 引用相对当前项目根；没有项目上下文时不启用。
  const targetId = useCodex((s) => terminalScope?.targetId ?? sideScope?.targetId ?? s.currentTargetId)
  const fileAction = (item: Attachment) => {
    const path = item.kind === 'file' && item.status === 'ready' ? item.targetPath : null
    return targetId && path ? () => openFile({ targetId, path }) : undefined
  }
  const root = useCodex((s) => terminalScope?.cwd ?? (sideScope ? sideScope.cwd : s.currentCwd))
  const threadId = useCodex((s) => terminalScope ? null : sideScope ? sideScope.threadId : s.currentThreadId)
  const turnId = useCodex((s) => targetId && threadId
    ? interruptTurnIdOf(s.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]) : null)
  const stopKey = JSON.stringify([targetId, agent, threadId, turnId])
  const [stopRequest, setStopRequest] = useState<{ key: string } | null>(null)
  const interrupting = running && stopRequest?.key === stopKey

  async function stopTurn() {
    if (interrupting) return
    const request = { key: stopKey }
    setStopRequest(request)
    try {
      await onInterrupt()
    } finally {
      setStopRequest((current) => current === request ? null : current)
    }
  }

  const draftRevision = useCodex((s) => s.access.draftRevision)
  const accessAddress: AccessAddress | null = !terminalScope && !queuedEdit && (!compact || sideScope) && targetId ? { targetId, agent, threadId } : null
  const accessMode = useCodex((s) => !accessAddress ? 'inherit' : sideScope && threadId === null
    ? sideScope.draftAccess ?? 'inherit' : getAccessSelection(s.access, accessAddress))
  const inPlanMode = terminalScope ? !!terminalScope.inPlanMode : accessMode === 'plan'
  const planReturn = useCodex((s) => accessMode === 'plan' && accessAddress ? planReturnSelection(s.access, accessAddress) : 'inherit')
  const inheritedMode = resolveAccessMode(agent, useSetting((settings) => settings.general.globalAccessModes))
  const setAccessMode = useCodex((s) => s.setAccessMode)
  const conversationCwd = useCodex((s) => targetId && threadId ? threadCwd(s, targetId, agent, threadId) : null)
  const rootUntrusted = useCwdUntrusted(targetId, root)
  const conversationUntrusted = useCwdUntrusted(targetId, conversationCwd)
  const untrustedCwd = rootUntrusted ? root : conversationUntrusted ? conversationCwd : null
  const accessDisabled = Boolean(disabled || sending || compactionStarting)
  const translationSupported = useCodex(s => !!targetId && s.sessions[sessionKey(targetId, agent)]?.openedConfig?.messageTranslation === true)
  const skipFirstTranslation = useCodex((s) => sideScope ? s.sideChats[sideScope.key]?.draftSkipTranslation === true
    : s.draftSkipTranslation === draftTranslationKey(s))
  const accessSupported = useCodex((s) => Boolean(targetId && s.sessions[sessionKey(targetId, agent)]?.openedConfig?.accessModes))
  const sendingPending = useCodex((s) => Boolean(targetId && threadId && s.pendingSends[pendingSendKey({ targetId, agent, threadId })]?.[0]?.sending))
  const footerRef = useRef<HTMLDivElement>(null)
  const hasFooter = !compact && !!footer
  useLayoutEffect(() => {
    const row = footerRef.current
    const container = row?.closest('.qn-vt-chat')?.parentElement
    if (!hasFooter || !row || !container) return
    // 主聊环境行在窄栏可以折行，侧聊跟随它的实际高度。
    const measure = () => {
      const height = row.getBoundingClientRect().height
      if (height) container.style.setProperty('--qn-chat-footer-height', `${height}px`)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => {
      observer.disconnect()
      container.style.removeProperty('--qn-chat-footer-height')
    }
  }, [hasFooter])

  const changeAccess = (mode: SessionAccessSelection) => {
    if (!accessAddress) return
    if (sideScope) setAccessMode(accessAddress, draftRevision, mode, sideScope.key)
    else setAccessMode(accessAddress, draftRevision, mode)
  }

  const imagePreviewTriggers = useRef(new Map<string, HTMLButtonElement>())
  const fileRef = useRef<HTMLInputElement>(null)
  const [sendMenuOffset, setSendMenuOffset] = useState({ side: 6, align: 0 })
  const {
    areaRef, mirrorRef, syncCaret, onKeyDown, suggestionAnchorRef, pendingShortcutId, imageSupport, imageBlock, attachmentTokens,
    tokenParts, highlightTokens, imeActive, attachments, hasAttachments, active, setActive, menuOpen, mentionOpen,
    mentionQuery, matches, candidates, mentionSearch, choose, chooseMention, blocked, busy, primary,
    modeText, sendHint, canSend, canSteer, canInsert, stopInPrimarySlot, suggestedText, acceptPromptSuggestion, shortcutAction,
    activateShortcut, addFiles, textareaHandlers, submit, queuedSaveAriaKeys,
  } = useComposerEditor({
    value, onChange, onSend, agent, running, sending, compacting, compactionStarting, steerBlocked, disabled, compact,
    targetId, root, terminalScope, inputRef, inPlanMode, annotationCount, onProjectQuote, projectQuoteKey, onQueuedEditFileReference, fontSize, fontFamily,
    attach, slash, shortcuts, promptSuggestion, suggestionBoundaryRef, queuedEdit,
  })
  useImperativeHandle(submitRef, () => () => submit())
  const editorHost = useAtomicComposer(areaRef, mirrorRef, syncCaret)
  const acceptsFileDrop = !!targetId && !!attach?.onAddFiles && !disabled && !sending
  const [draggingFiles, setDraggingFiles] = useState(false)
  const dragDepth = useRef(0)
  useLayoutEffect(() => {
    if (acceptsFileDrop) return
    dragDepth.current = 0
    setDraggingFiles(false)
  }, [acceptsFileDrop])
  // pi 原生没有审批机制，必须如实提示，不能伪造审批卡片。
  const noApprovals = !AGENT_CAPABILITIES[agent].approvals || capabilities?.approvals === false
  const showNoApprovals = !terminalScope && noApprovals && (!compact || !!sideScope)
  const hasSendMenu = (running || !!onScheduleSend) && canSend && !compactionStarting
  const alignSendMenu = (event: MouseEvent<HTMLElement>) => {
    const button = event.currentTarget.getBoundingClientRect()
    // 右键菜单以指针为锚点，偏移到按钮的右上角，避免点击位置改变摆放。
    setSendMenuOffset({ side: event.clientY - button.top + 6, align: event.clientX - button.right })
  }
  // 没有待发内容时才接管发送键，有草稿仍按正常发送。
  const continuing = !!continueAction && !busy && !canSend && !value.trim() && !hasAttachments &&
    annotationCount === 0 && !slash?.skills.length
  const sendEnabled = continuing ? !continueAction.disabled : canSend
  const stopGuard = useStopSendGuard(JSON.stringify([targetId, agent, threadId, sideScope?.key]), running, stopInPrimarySlot)
  const sendButton = (
    <button
      type="button"
      className={cn(
        'qn-press inline-flex h-8 items-center justify-center gap-1 overflow-hidden text-ui-sm font-medium outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover',
        busy ? 'rounded-lg pl-2.5 pr-3' : 'w-8 rounded-full',
        sendEnabled ? 'bg-qn-text text-qn-bg hover:bg-qn-text/90' : 'bg-qn-fg/12 text-qn-dim',
      )}
      disabled={!sendEnabled}
      aria-label={busy ? primary.label : continuing ? t('继续') : t('发送')}
      aria-haspopup={hasSendMenu ? 'menu' : undefined}
      onPointerDown={stopGuard.pointerDown}
      onClick={(event) => {
        if (!stopGuard.ignore(event)) return continuing ? continueAction.onClick() : submit()
      }}
    >
      {continuing ? <Play size={16} strokeWidth={2.2} aria-hidden /> : <ArrowUp size={18} strokeWidth={2.2} aria-hidden />}
      {busy && <span>{primary.label}</span>}
    </button>
  )

  const attachmentPicker = attach?.onAddFiles && (
    <>
      <Tip align="end" label={imageSupport.allowed ? t('添加图片或文件（也可粘贴、拖入）') : t('{reason}，只能添加文件', { reason: translateMessage(imageSupport.reason ?? '') })}>
        <IconButton label={t('添加附件')} tooltip={false} disabled={disabled || (terminalScope && sending)} onClick={() => fileRef.current?.click()}>
          <Paperclip size={18} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />
        </IconButton>
      </Tip>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])]
          event.target.value = ''
          if (files.length) addFiles(files)
        }}
      />
    </>
  )

  return (
    <div className={cn('qn-vt-composer shrink-0 pb-3 pt-1', compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6')}>
      <div ref={suggestionAnchorRef} className={cn('relative mx-auto', contentWidthClassName)}>
        <ErrorNote message={error} copyable className="qn-scroll mb-2 max-h-[min(5rem,10cqh)] overflow-y-auto" onClose={onClearError} />

        {menuOpen && slash && (
          <SlashMenu items={matches} active={active} loading={slash.loading} onHover={setActive} onChoose={choose} />
        )}
        {mentionOpen && mentionQuery !== null && (
          <MentionMenu
            items={candidates}
            active={active}
            query={mentionQuery}
            searching={mentionSearch.searching}
            error={mentionSearch.error}
            onHover={setActive}
            onChoose={chooseMention}
          />
        )}

        {!queuedEdit && <PiWidgetLines lines={piExtensionUi?.above} />}
        {!queuedEdit && (showNoApprovals || (attach && !imageSupport.allowed) || imageBlock) && (
          <div className={cn('mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm leading-4', !showNoApprovals && 'px-3')}>
            {showNoApprovals && (
              <span className={cn(
                'inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-0.5',
                toolsDisabled ? 'bg-qn-panel text-qn-muted' : 'bg-qn-warn/10 text-qn-warn',
              )}>
                {toolsDisabled ? (
                  <>
                    <ShieldOff size={13} className="shrink-0" aria-hidden />
                    <span>{t('此侧聊已禁用工具')}</span>
                  </>
                ) : (
                  <>
                    <ShieldAlert size={13} className="shrink-0" aria-hidden />
                    <span className="font-medium">{t('无审批')}</span>
                    <span className="text-qn-muted">{t('· 工具直接执行')}</span>
                  </>
                )}
              </span>
            )}
            {attach && !imageSupport.allowed && (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-qn-muted">
                <ImageOff size={12} className="shrink-0" aria-hidden />
                {t('{reason}，图片附件已禁用', { reason: translateMessage(imageSupport.reason ?? '') })}
                {imageSupport.refresh && (
                  <button type="button" className="shrink-0 rounded px-1 text-qn-accent outline-none hover:underline focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
                    onClick={imageSupport.refresh}>
                    {t('刷新模型配置')}
                  </button>
                )}
              </span>
            )}
            {imageBlock && imageSupport.allowed && <span className="text-qn-warn">{translateMessage(imageBlock)}</span>}
          </div>
        )}
        {shortcuts && shortcuts.entries.length > 0 && (
          <ComposerShortcutBar shortcuts={shortcuts.entries} disabled={!!disabled} pendingId={pendingShortcutId}
            actionFor={shortcutAction} onActivate={activateShortcut} />
        )}
        <div
          className={cn('qn-composer-surface relative', disabled && 'opacity-70')}
          style={{ ['--qn-composer-min-height' as string]: `${COMPOSER_MIN_HEIGHT[heightKey]}px` }}
          onDragEnter={(event) => {
            if (!acceptsFileDrop || !composerFileDragTarget(event)) return
            event.preventDefault()
            // 在输入框子元素之间移动时也会触发进入和离开，保留拖放提示。
            dragDepth.current += 1
            setDraggingFiles(true)
          }}
          onDragOver={(event) => {
            if (!acceptsFileDrop || !composerFileDragTarget(event)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }}
          onDragLeave={(event) => {
            if (!composerFileDragTarget(event)) return
            dragDepth.current = Math.max(0, dragDepth.current - 1)
            if (dragDepth.current === 0) setDraggingFiles(false)
          }}
          onDropCapture={(event) => {
            const target = composerFileDragTarget(event)
            if (!target) return
            event.preventDefault()
            // 先接收文件，避免编辑器再处理同一次拖放。
            event.stopPropagation()
            dragDepth.current = 0
            setDraggingFiles(false)
            if (acceptsFileDrop) addFiles([...event.dataTransfer.files], { append: !target.closest('.qn-composer-editor') })
          }}
        >
          <DesktopComposerResize heightKey={heightKey} onChange={setHeight} />
          {hasAttachments && (
            <ImagePreviewGroup>
              <div className="qn-scroll flex max-h-[clamp(4.25rem,12cqh,6rem)] flex-wrap items-center gap-2 overflow-y-auto px-4 pt-3">
                {attach && attachments.map((item) => (
                  <AttachmentChip
                    key={item.id}
                    item={item}
                    problem={item.kind === 'image' && !imageSupport.allowed ? imageSupport.reason : null}
                    onRemove={() => attach.onRemoveAttachment(item.id)}
                    onOpen={fileAction(item)}
                    previewButtonRef={item.kind === 'image' ? (button) => {
                      const token = imagePlaceholder(item.name)
                      if (button) imagePreviewTriggers.current.set(token, button)
                      else imagePreviewTriggers.current.delete(token)
                    } : undefined}
                  />
                ))}
              </div>
            </ImagePreviewGroup>
          )}
          {context}
          <div className="qn-composer-editor relative" data-composing={imeActive || undefined}>
            <div ref={editorHost} className="qn-atomic-host" onKeyDownCapture={onKeyDown} />
            {highlightTokens && (
              <div
                ref={mirrorRef}
                className={cn(TEXT_LAYOUT, 'qn-composer-mirror pointer-events-none absolute inset-0 overflow-hidden text-qn-text forced-colors:hidden')}
              >
                {tokenParts.map(({ text: part, kind }, index) => {
                  if (kind === 'text') return <span key={index} aria-hidden="true">{part}</span>
                  const item = kind === 'attachment' ? attachmentTokens.get(part) : undefined
                  const skill = kind === 'skill' ? [...(slash?.skills ?? []), ...(slash?.knownSkills ?? [])].find((entry) => entry.name === part.slice(1)) : undefined
                  const image = item?.kind === 'image'
                  const open = skill?.path && targetId ? () => openFile({ targetId, path: skill.path })
                    : image ? () => imagePreviewTriggers.current.get(part)?.click() : item ? fileAction(item) : undefined
                  const Icon = image ? ImageIcon : FileText
                  const label = <>{part}<i aria-hidden><span data-label={item ? part.slice(1, -1) : part}>{item && <Icon className="qn-reference-icon" />}</span></i></>
                  const className = kind === 'skill' ? 'qn-composer-skill-reference' : 'qn-composer-attachment-reference'
                  if (!open) return <span key={index} aria-hidden="true" className={className} data-inline-code={part}>{label}</span>
                  return <span
                    key={index}
                    role="button"
                    tabIndex={0}
                    aria-label={item ? image ? t('预览 {name}', { name: item.name }) : `${t('打开附件')} ${item.name}` : `${t('查看技能')} ${skill?.name}`}
                    data-qn-tip={item?.name ?? skill?.path}
                    data-qn-tip-align="start"
                    data-inline-code={part}
                    aria-haspopup={image ? 'dialog' : undefined}
                    className={cn(className, 'pointer-events-auto relative z-10 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover',
                      image && 'qn-composer-image-reference')}
                    onClick={open}
                    onKeyDown={(event) => {
                      if (item && (event.key === 'Backspace' || event.key === 'Delete')) {
                        event.preventDefault()
                        attach?.onRemoveAttachment(item.id)
                        areaRef.current?.focus()
                        return
                      }
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      open()
                    }}
                  >{label}</span>
                })}
                {value.endsWith('\n') && <span aria-hidden="true">{'\u200b'}</span>}
              </div>
            )}
            <textarea
              ref={areaRef}
              className={cn(
                TEXT_LAYOUT,
                'qn-scroll relative block w-full resize-none overflow-x-hidden bg-transparent outline-none placeholder:text-qn-dim',
                'min-h-(--qn-composer-min-height) max-h-[min(40vh,max(var(--qn-composer-min-height),25cqh))] [field-sizing:content]',
                'text-qn-text',
                highlightTokens && 'qn-composer-mirrored',
              )}
              rows={1}
              wrap="soft"
              // 关闭系统拼写检查：中英混排和代码片段会被误标红色波浪线。
              spellCheck={false}
              value={value}
              disabled={disabled}
              autoFocus={autoFocus}
              aria-label={queuedEdit ? t('排队消息正文') : placeholder ?? agentPlaceholder(agent)}
              placeholder={
                queuedEdit ? t('排队消息正文') : suggestedText ? undefined : placeholder ?? (disabled
                  ? t('请先连接目标')
                  : slash
                    ? terminalScope
                      ? terminalScope.draft
                        ? t('{placeholder}，输入 / 使用技能，@ 引用文件', { placeholder: agentPlaceholder(agent) })
                        : t('{placeholder}，输入 / 使用命令，@ 引用文件', { placeholder: agentPlaceholder(agent) })
                      : targetId && root
                        ? t('{placeholder}，输入 / 使用命令和技能，@ 引用文件', { placeholder: agentPlaceholder(agent) })
                        : t('{placeholder}，输入 / 使用命令和技能', { placeholder: agentPlaceholder(agent) })
                    : agentPlaceholder(agent))
              }
              {...textareaHandlers}
            />
            {resized && (
              <IconButton size="sm" label={t('恢复默认高度')} tooltipAlign="end" className="absolute right-3 top-2 z-10"
                onMouseDown={(event) => event.preventDefault()} onClick={() => setHeight(null)}>
                <FoldVertical size={14} aria-hidden />
              </IconButton>
            )}
            {suggestedText && (
              // 右上角有恢复高度按钮时让出位置，与正文的右侧留白一致。
              <div className={cn('pointer-events-none absolute left-4 top-3.5 flex', resized ? 'right-11' : 'right-4')}>
                <button type="button" onClick={acceptPromptSuggestion}
                  aria-label={t('填入建议：{text}', { text: suggestedText })}
                  className="pointer-events-auto inline-flex min-w-0 items-center gap-2 rounded-sm text-left font-(family-name:--qn-composer-font-family) text-[length:var(--qn-composer-font-size,15px)] leading-[1.7] text-qn-muted hover:text-qn-text focus-visible:outline focus-visible:outline-qn-outline-hover"
                >
                  <span className="min-w-0 truncate">{suggestedText}</span>
                  <kbd className="shrink-0 rounded-sm bg-qn-inset px-1 text-ui-xs" aria-hidden>Tab</kbd>
                </button>
              </div>
            )}
          </div>
          {queuedEdit ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 pl-(--qn-composer-padding-inline) pr-3 pt-1">
              <span className="text-ui-sm font-medium text-qn-muted">{t('重新编辑排队消息')}</span>
              <div className="ml-auto flex items-center gap-1.5">
                {attachmentPicker}
                <IconButton label={t('移除排队消息')} danger onClick={queuedEdit.remove}>
                  <Trash2 size={15} aria-hidden />
                </IconButton>
                <button type="button" className="qn-button-subtle" aria-keyshortcuts="Escape" onClick={queuedEdit.cancel}>{t('取消')}</button>
                <button type="button" className="qn-button" aria-keyshortcuts={queuedSaveAriaKeys}
                  onClick={queuedEdit.save} disabled={!queuedEdit.canSave}>{t('保存')}</button>
              </div>
            </div>
          ) : <div className="flex flex-wrap items-center gap-1.5 pb-2 pl-(--qn-composer-padding-inline) pr-2 pt-1 whitespace-nowrap">
            {/* 按控件实际宽度决定发送按钮是否换行，避免模型选择器被挤到只剩几个字。 */}
            <div className="qn-composer-tools flex min-w-0 grow items-center gap-1.5 empty:hidden">
              {leading}
              {!terminalScope && targetId && translationSupported && <TranslationButton key={JSON.stringify([targetId, agent, threadId])}
                onConfigure={isWebWorkbench() ? undefined : () => openSettings('translation', targetId)}
                scope={{ agent, threadId: threadId ?? undefined }}
                draft={threadId || sending ? undefined : { skip: skipFirstTranslation,
                  onSkip: skip => useCodex.getState().setDraftSkipTranslation(skip, sideScope?.key) }}
                request={(method, params) => call('server.req', { targetId, method, params })}
                subscribe={load => onServerEvt('translation.changed', id => { if (id === targetId) load() })}
                dialog={(body, close) => <Modal title={t('消息翻译')} onClose={close}>{body}</Modal>} />}
              {inPlanMode && (terminalScope || (accessAddress && !untrustedCwd && !noApprovals)) && (
                // 窄终端窗保留权限菜单的计划图标，给模型名留出空间。
                <span role="status" className={cn('inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-qn-accent/12 pl-2.5 text-ui-sm text-qn-text',
                  terminalScope ? 'pr-2.5 @max-[28rem]:sr-only' : 'pr-1')}>
                  {!terminalScope && <ListTodo size={13} className="shrink-0 text-qn-accent" aria-hidden />}
                  {t('计划模式')}
                  {/* CLI 只上报当前档位，退出时由用户在权限菜单明确选下一档。 */}
                  {accessAddress && <button
                    type="button"
                    className="inline-flex size-5 items-center justify-center rounded-sm text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40"
                    aria-label={t('退出计划模式')}
                    disabled={Boolean(disabled || sending || compactionStarting)}
                    onClick={() => changeAccess(planReturn)}
                  >
                    <X size={12} aria-hidden />
                  </button>}
                </span>
              )}
              {accessAddress && !noApprovals && (untrustedCwd ? (
                <ProjectTrustButton key={accessKey(accessAddress)} targetId={accessAddress.targetId}
                  cwd={untrustedCwd} disabled={accessDisabled} />
              ) : (
                <AccessModePicker
                  key={`${accessKey(accessAddress)}:${threadId === null ? draftRevision : ''}`}
                  agent={agent}
                  mode={accessMode}
                  inheritedMode={inheritedMode}
                  supported={accessSupported}
                  // 运行中也可修改：访问模式在每轮 turn/start 时读取，当前这一轮不受影响。
                  disabled={accessDisabled}
                  deferred={running || sendingPending}
                  onChange={changeAccess}
                />
              ))}
              {model}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {trailing}
              {attachmentPicker}
              {running && (
                <IconButton
                  label={interrupting ? t('正在中断') : t('停止运行')}
                  tooltipAlign="end"
                  className={cn(
                    'rounded-full',
                    // 独占发送位时与发送键同为实心主按钮；旁边还有发送键时退为浅底，只留一个主操作。
                    stopInPrimarySlot
                      ? 'bg-qn-text text-qn-bg hover:bg-qn-text/90 hover:text-qn-bg disabled:hover:bg-qn-text'
                      : 'bg-qn-fg/12 text-qn-text hover:bg-qn-fg/18 disabled:hover:bg-qn-fg/12',
                    'focus-visible:ring-offset-2 focus-visible:ring-offset-qn-composer',
                  )}
                  aria-busy={interrupting}
                  disabled={interrupting || (terminalScope && !terminalScope.canStop)}
                  onClick={() => { stopGuard.markStop(); void stopTurn() }}
                >
                  {interrupting ? <LoadingIcon size={14} className="text-current" /> :
                    <span className="size-[12px] rounded-[2.5px] bg-current" aria-hidden />}
                </IconButton>
              )}
              {!stopInPrimarySlot && <Tip align="end" label={continuing ? t('继续上一轮') : blocked ? translateMessage(blocked) : hasSendMenu ? (
                <>{sendHint}<br />{t('右键选择发送方式')}</>
              ) : sendHint}>
                <span className="inline-flex">
                  {hasSendMenu ? (
                    <ContextMenu.Root>
                      <ContextMenu.Trigger asChild onContextMenu={alignSendMenu} onPointerDown={(event) => {
                        if (event.pointerType !== 'mouse') alignSendMenu(event)
                      }}>{sendButton}</ContextMenu.Trigger>
                      <ContextMenuContent aria-label={t('发送方式')} side="top" sideOffset={sendMenuOffset.side}
                        align="end" alignOffset={sendMenuOffset.align} collisionPadding={8}
                        className="qn-chat-float qn-scroll max-h-(--radix-context-menu-content-available-height) overflow-y-auto overscroll-contain">
                        {running && <>
                          <ContextMenuItem hint={modeText.queue.hint} onSelect={() => submit('queue')}>
                            {modeText.queue.label}
                          </ContextMenuItem>
                          <ContextMenuItem disabled={!canSteer} hint={canSteer ? modeText.steer.hint : t('当前无法引导')}
                            onSelect={() => submit('steer')}>
                            {modeText.steer.label}
                          </ContextMenuItem>
                          <ContextMenuItem disabled={!canInsert} hint={modeText.immediate.hint} onSelect={() => submit('immediate')}>
                            {modeText.immediate.label}
                          </ContextMenuItem>
                        </>}
                        {onScheduleSend && <>
                          {running && <ContextMenuSeparator />}
                          <ContextMenuItem icon={<CalendarClock size={14} />} onSelect={onScheduleSend}>
                            {t('定时发送')}
                          </ContextMenuItem>
                        </>}
                      </ContextMenuContent>
                    </ContextMenu.Root>
                  ) : sendButton}
                </span>
              </Tip>}
            </div>
          </div>}
          {draggingFiles && acceptsFileDrop && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-qn-outline bg-qn-bg/85 px-2 text-center text-ui-md text-qn-text">
              <ImagePlus size={20} className="shrink-0 text-qn-accent" aria-hidden />
              {t('松开以添加图片或文件')}
            </div>
          )}
        </div>
        {!queuedEdit && piExtensionUi && <PiWidgetLines lines={[...piExtensionUi.below, ...piExtensionUi.status]} />}
        {compact ? <div aria-hidden className="mt-1.5 min-h-[var(--qn-chat-footer-height,1.5rem)]" /> : footer && (
          <div ref={footerRef} className="mt-1.5 flex min-h-6 items-baseline gap-x-2 px-(--qn-composer-padding-inline) py-0.5 text-ui-xs text-qn-muted @max-[30rem]:flex-wrap @max-[30rem]:gap-y-1 @min-[30rem]:gap-x-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}

function PiWidgetLines({ lines }: { lines?: readonly string[] }) {
  if (!lines?.length) return null
  return <div className="qn-scroll my-1 max-h-[min(6rem,18cqh)] overflow-y-auto whitespace-pre-wrap wrap-anywhere px-3 text-ui-sm text-qn-muted">
    {lines.join('\n')}
  </div>
}
