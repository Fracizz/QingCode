import type { UserInput } from '@qn/codex-client'
import { CornerDownRight, FileText, GitBranch, Image as ImageIcon, ListEnd, ListStart, MessageSquarePlus, MoreHorizontal, PanelRightOpen, Pencil, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { AGENT_CAPABILITIES, COMPACT_COMMAND, formatAsyncQuestionReplies, formatQueuedMessageText, isChatCommandInput, parseAsyncQuestionReply, splitUserText, t, turnSteerBlock } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { isAbsolutePath, joinPath } from '../features/files/fileLinks'
import { openFile } from '../features/workspace/openers'
import { sessionKey } from '../lib/agents'
import { basename } from '../lib/attachments'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress, PendingSend } from '../store/codexState'
import { usesPersistentSideFork } from '../store/codexSideChats'
import { canContinueQueued, isPendingBranch, type PendingThreadMode } from '../store/pendingQueue'
import { FeedbackRow } from './FeedbackRow'
import { ImagePreviewGroup } from './ImagePreview'
import { LoadingIcon } from './LoadingIcon'
import { MessageImage } from './MessageImage'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from './primitives'
import { Badge, IconButton, Modal } from './ui'

const queueActionClass = 'qn-press inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40 aria-disabled:text-qn-muted'

function attachmentPreviews(input: readonly UserInput[], imageNames: readonly string[], targetId: string, cwd: string | null) {
  let imageCount = 0
  return input.flatMap((entry, index) => {
    if (entry.type === 'image' || entry.type === 'localImage') imageCount++
    if (entry.type === 'image' && 'url' in entry && entry.url.startsWith('data:image/')) {
      const label = `${t('图片')} ${imageCount}`
      const name = imageNames[imageCount - 1]
      return <MessageImage key={index} src={entry.url} label={label} tooltip={name ? `${label} · [${name}]` : undefined} compact />
    }
    if (entry.type !== 'mention' && entry.type !== 'localImage' && entry.type !== 'localAudio') return []

    const Icon = entry.type === 'localImage' ? ImageIcon : FileText
    const name = 'name' in entry ? entry.name : basename(entry.path)
    const label = `${t('打开附件')} ${name}`
    const path = isAbsolutePath(entry.path) ? entry.path : cwd && entry.path.trim() ? joinPath(cwd, entry.path) : null
    return (
      <IconButton key={index} label={label} size="sm" disabled={!path}
        className="bg-qn-panel"
        onClick={() => { if (path) openFile({ targetId, path }) }}>
        <Icon size={13} aria-hidden />
      </IconButton>
    )
  })
}

function QueueMessageContent({ text, input, targetId, cwd, compact, compactInstructions }: {
  text: string; input: UserInput[]; targetId: string; cwd: string | null; compact?: boolean; compactInstructions?: string
}) {
  if (compact) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <code className="qn-inline-code">{COMPACT_COMMAND}</code>
        {compactInstructions && <span className="truncate text-qn-muted" data-qn-tip={compactInstructions}>{compactInstructions}</span>}
      </div>
    )
  }
  const body = formatQueuedMessageText(text, input)
  const attachments = attachmentPreviews(input, splitUserText(text).images, targetId, cwd)
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {(body || !attachments.length) && (
        <span className="min-w-0 truncate" data-qn-tip={body || undefined} data-qn-tip-align="start" data-qn-tip-size="compact">
          {body || t('附件或技能')}
        </span>
      )}
      {attachments.length > 0 && (
        <div className={`flex shrink-0 flex-wrap gap-1 py-0.5 ${body ? 'max-w-1/2' : 'max-w-full'}`}>
          <ImagePreviewGroup>{attachments}</ImagePreviewGroup>
        </div>
      )}
    </div>
  )
}

const startAction = { mode: 'start', label: t('新对话开始'), Icon: MessageSquarePlus } as const
const continueAction = { mode: 'continue', label: t('新对话继续'), Icon: GitBranch } as const
const sideContinueAction = { mode: 'side-continue', label: t('侧边栏继续'), Icon: PanelRightOpen } as const

export function newThreadActions(agent: AgentKind) {
  return canContinueQueued(agent) ? [startAction, continueAction, sideContinueAction] : [startAction]
}

const continueDescription = t('分支继承至最近结束的一轮。首轮仍在运行时使用已保存的内容。')
const destinationText = {
  start: { title: t('新对话开始'), description: t('从空白对话开始，用这条消息作为第一条消息。'), submit: t('在新对话发送') },
  continue: { title: t('新对话继续'), description: continueDescription, submit: t('在新对话发送') },
  'side-continue': { title: t('侧边栏继续'), description: t('侧聊优先继承最近结束的轮次，也可带简短摘录开始。'), submit: t('在侧边栏发送') },
}

export function SendQueue({
  targetId, agent, threadId, running, resumeDisabled, compact, allowNewThread, contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default, editingId, onEdit, onSteer,
}: {
  targetId: string | null
  agent: AgentKind
  threadId: string | null
  running: boolean
  resumeDisabled?: boolean
  compact?: boolean
  /** 只在主对话提供将排队消息移到新会话的入口。 */
  allowNewThread?: boolean
  contentWidthClassName?: string
  editingId?: number
  onEdit: (chat: ChatAddress, item: PendingSend) => boolean
  onSteer?: () => void
}) {
  const chat = targetId && threadId ? { targetId, agent, threadId } : null
  const key = chat ? pendingSendKey(chat) : null
  const pending = useCodex((state) => key ? state.pendingSends[key] : undefined)
  const cwd = useCodex((state) => state.currentTargetId === targetId ? state.currentCwd : null)
  const showSteer = running && AGENT_CAPABILITIES[agent].steer
  const cannotSteer = useCodex((state) => !!(showSteer && pending?.length && targetId && threadId && key &&
    turnSteerBlock(agent, state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId], !!state.compacting[key]) !== null))
  const remove = useCodex((state) => state.removePendingSend)
  const retry = useCodex((state) => state.retryPendingSend)
  const hold = useCodex((state) => state.holdPendingSend)
  const steer = useCodex((state) => state.steerPendingSend)
  const insert = useCodex((state) => state.interruptPendingSend)
  const sendInNewThread = useCodex((state) => state.sendPendingInNewThread)
  const [destination, setDestination] = useState<{ id: number; mode: PendingThreadMode } | null>(null)
  const [moving, setMoving] = useState(false)
  // 选择新会话期间暂停这条消息的自动发送，关闭弹窗时恢复。
  const release = useRef<((resume?: boolean) => void) | null>(null)
  const focusComposer = useRef(false)
  const menuTriggers = useRef(new Map<number, HTMLButtonElement>())
  useEffect(() => () => release.current?.(), [])
  if (!chat || !pending?.length) return null

  const turnSteerHint = cannotSteer ? t('当前无法引导') : null
  const canContinue = canContinueQueued(agent)
  const threadActions = allowNewThread ? newThreadActions(agent) : []

  const holdItem = (id: number) => {
    if (release.current) return false
    release.current = hold(chat, id)
    return !!release.current
  }
  const releaseItem = (resume = true) => {
    release.current?.(resume)
    release.current = null
  }
  const closeDestination = () => {
    if (moving) return
    releaseItem()
    setDestination(null)
  }
  const submitDestination = async () => {
    if (!destination || moving) return
    releaseItem(false)
    setMoving(true)
    try {
      await sendInNewThread(chat, destination.id, destination.mode)
      setDestination(null)
    } finally {
      setMoving(false)
    }
  }

  const moved = pending?.find((item) => item.id === destination?.id)
  const continuing = destination !== null && isPendingBranch(destination.mode)
  const restoreMenuFocus = (event: Event, id: number) => {
    const button = menuTriggers.current.get(id)
    if (!button) return
    event.preventDefault()
    button.focus()
  }

  return (
    <div className={`shrink-0 py-1.5 ${compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6'}`}>
      <section
        aria-label={t('发送队列')}
        className={`mx-auto rounded-lg bg-qn-card px-3 pb-0.5 text-ui-sm shadow-(--qn-card-shadow) ${contentWidthClassName}`}
      >
        <div className="flex min-h-7 items-center gap-1.5 py-1 text-ui-xs font-medium text-qn-muted">
          <ListEnd size={14} className="shrink-0" aria-hidden />
          <span>{t('排队消息（{count}）', { count: pending.length })}</span>
        </div>
        <ul className="qn-scroll max-h-32 divide-y divide-qn-card-divider overflow-y-auto overscroll-contain border-t border-qn-card-divider">
          {pending.map((item) => {
            const editing = editingId === item.id
            const replies = parseAsyncQuestionReply(item.text)
            const showItemSteer = showSteer && !editing && !item.sending && !item.compact
            const steerBlocked = showItemSteer && isChatCommandInput(agent, item.input)
              ? t('此命令需在新一轮发送') : turnSteerHint
            return (
              <li key={item.id} aria-current={editing || undefined}>
                <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 px-0.5 py-1">
                  <div className="min-w-0 flex-[1_1_8rem]">
                    <QueueMessageContent text={replies ? formatAsyncQuestionReplies(replies) : item.text}
                      input={item.input} targetId={chat.targetId} cwd={cwd} compact={item.compact} compactInstructions={item.compactInstructions} />
                  </div>
                  <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-1 gap-y-0.5">
                    {editing && <Badge>{t('编辑中')}</Badge>}
                    {item.sending && (
                      <span role="status" className="inline-flex shrink-0 items-center gap-1 text-ui-xs text-qn-muted">
                        <LoadingIcon />{t('发送中…')}
                      </span>
                    )}
                    {!editing && item.error && (
                      <button
                        type="button"
                        disabled={running || resumeDisabled || item.sending}
                        className={queueActionClass}
                        onClick={() => retry(chat)}
                      >
                        {t('继续发送')}
                      </button>
                    )}
                    {showItemSteer && (
                      <button
                        type="button"
                        className={queueActionClass}
                        aria-disabled={!!steerBlocked}
                        data-qn-tip={steerBlocked ?? (agent === 'claude' ? t('本轮结束时可能进入下一轮') : t('补充到当前一轮'))}
                        onClick={() => {
                          if (steerBlocked) return
                          onSteer?.()
                          void steer(chat, item.id)
                        }}
                      >
                        <CornerDownRight size={12} aria-hidden />{t('引导')}
                      </button>
                    )}
                    {!editing && !item.sending && !item.compact && !replies && running && (
                      <button
                        type="button"
                        className={queueActionClass}
                        data-qn-tip={t('打断当前一轮后立即发送')}
                        onClick={() => void insert(chat, item.id)}
                      >
                        <ListStart size={12} aria-hidden />{t('插入')}
                      </button>
                    )}
                    {!editing && !item.sending && !item.compact && !replies && (
                      <Menu>
                        <MenuTrigger asChild>
                          <IconButton label={t('更多操作')} size="sm" ref={(button) => {
                            if (!button) return
                            menuTriggers.current.set(item.id, button)
                            return () => { menuTriggers.current.delete(item.id) }
                          }}>
                            <MoreHorizontal size={14} aria-hidden />
                          </IconButton>
                        </MenuTrigger>
                        <MenuContent align="end" onCloseAutoFocus={(event) => {
                          if (release.current || focusComposer.current) event.preventDefault()
                          focusComposer.current = false
                        }}>
                          <MenuItem disabled={editingId !== undefined} icon={<Pencil size={14} aria-hidden />} onSelect={() => {
                            focusComposer.current = onEdit(chat, item)
                          }}>
                            {t('重新编辑')}
                          </MenuItem>
                          {threadActions.length > 0 && <MenuSeparator />}
                          {threadActions.map(({ mode, label, Icon }) => (
                            <MenuItem key={mode} icon={<Icon size={14} aria-hidden />} onSelect={() => {
                              if (holdItem(item.id)) setDestination({ id: item.id, mode })
                            }}>
                              {label}
                            </MenuItem>
                          ))}
                        </MenuContent>
                      </Menu>
                    )}
                    {!editing && (
                      <IconButton label={t('移除排队消息')} size="sm" disabled={item.sending} onClick={() => remove(chat, item.id)}>
                        <X size={13} aria-hidden />
                      </IconButton>
                    )}
                  </div>
                </div>
                {item.error && <FeedbackRow message={item.error} dismissible={false} className="px-0.5 pb-1 text-ui-xs text-qn-warn" />}
              </li>
            )
          })}
        </ul>
      </section>
      {destination && (
        <Modal
          title={destinationText[destination.mode].title}
          description={destination.mode === 'side-continue'
            ? usesPersistentSideFork(agent)
              ? `${t('侧聊会从最近已结束的轮次创建分支，首轮未结束时改用附带摘录的临时对话。')} ${t('分支历史将保留，可在会话列表中继续。')}`
              : `${destinationText[destination.mode].description} ${t('结束后将清除这次临时对话。')}`
            : destinationText[destination.mode].description}
          onClose={closeDestination}
          onCloseAutoFocus={(event) => restoreMenuFocus(event, destination.id)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" disabled={moving} onClick={closeDestination}>{t('取消')}</button>
              <button type="button" className="qn-button disabled:opacity-40" disabled={!moved || moving || (continuing && !canContinue)}
                onClick={() => void submitDestination()}>{moving ? t('正在发送…') : destinationText[destination.mode].submit}</button>
            </div>
          }
        >
          {moved ? (
            <p className="max-h-32 overflow-y-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-inset p-2 text-ui-sm">
              {formatQueuedMessageText(moved.text, moved.input) || t('附件或技能')}
            </p>
          ) : <p className="text-qn-muted">{t('这条消息已离开队列。')}</p>}
          {continuing && !canContinue && <p role="status" className="mt-2 text-ui-sm text-qn-warn">{t('当前对话不支持创建分支')}</p>}
          <p className="mt-2 text-ui-sm text-qn-muted">{t('新对话按默认权限运行，不继承本对话单独设置的访问模式。')}</p>
        </Modal>
      )}
    </div>
  )
}

