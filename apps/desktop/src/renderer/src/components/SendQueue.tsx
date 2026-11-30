import type { UserInput } from '@qn/codex-client'
import { CornerDownRight, FileText, GitBranch, Image as ImageIcon, ListEnd, ListStart, MessageSquarePlus, MoreHorizontal, PanelRightOpen, Pencil, Wand2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { COMPACT_COMMAND, formatQueuedMessageText, isSlashInput, splitUserText, t, translateMessage, turnSteerBlock } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { isAbsolutePath, joinPath } from '../features/files/fileLinks'
import { openFile } from '../features/workspace/openers'
import { agentLabel, sessionKey } from '../lib/agents'
import { basename } from '../lib/attachments'
import { SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress, PendingSend } from '../store/codexState'
import { canContinueQueued, isPendingBranch, type PendingThreadMode } from '../store/pendingQueue'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from './primitives'
import { IconButton, Modal } from './ui'

function attachmentPreviews(input: readonly UserInput[], imageNames: readonly string[], targetId: string, cwd: string | null) {
  let imageCount = 0
  return input.flatMap((entry, index) => {
    if (entry.type === 'image' || entry.type === 'localImage') imageCount++
    if (entry.type === 'image' && 'url' in entry && entry.url.startsWith('data:image/')) {
      const label = `${t('图片')} ${imageCount}`
      const name = imageNames[imageCount - 1]
      return <MessageImage key={index} src={entry.url} label={label} tooltip={name ? `${label} · [${name}]` : undefined} compact />
    }
    if (entry.type !== 'mention' && entry.type !== 'skill' && entry.type !== 'localImage' && entry.type !== 'localAudio') return []

    const Icon = entry.type === 'skill' ? Wand2 : entry.type === 'localImage' ? ImageIcon : FileText
    const name = 'name' in entry ? entry.name : basename(entry.path)
    const label = `${entry.type === 'skill' ? t('查看技能') : t('打开附件')} ${name}`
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

function QueueMessageContent({ text, input, targetId, cwd, compact }: {
  text: string; input: UserInput[]; targetId: string; cwd: string | null; compact?: boolean
}) {
  if (compact) {
    const label = t('压缩对话')
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <code className="qn-inline-code shrink-0">{COMPACT_COMMAND}</code>
        <span className="min-w-0 truncate text-qn-muted" data-qn-tip={label}>{label}</span>
      </div>
    )
  }
  const body = formatQueuedMessageText(text, input)
  const attachments = attachmentPreviews(input, splitUserText(text).images, targetId, cwd)
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {(body || !attachments.length) && <span className="min-w-0 truncate" data-qn-tip={body || undefined}>{body || t('附件或技能')}</span>}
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
const sideStartAction = { mode: 'side', label: t('侧边栏开始'), Icon: PanelRightOpen } as const
const sideContinueAction = { mode: 'side-continue', label: t('侧边栏继续'), Icon: PanelRightOpen } as const

/** 能分支的 Agent 可在主区或侧边继续，Claude / pi 也提供空白侧聊入口。 */
export function newThreadActions(agent: AgentKind) {
  const canFork = canContinueQueued(agent)
  return [
    startAction,
    ...(canFork ? [continueAction] : []),
    ...(agent === 'codex' ? [] : [sideStartAction]),
    ...(canFork ? [sideContinueAction] : []),
  ]
}

const destinationText = {
  start: { title: t('新对话开始'), description: t('从空白对话开始，用这条消息作为第一条消息。'), submit: t('在新对话发送') },
  continue: { title: t('新对话继续'), description: t('继承最后一个已结束轮次的上下文，在新对话里发送这条消息。'), submit: t('在新对话发送') },
  side: { title: t('侧边栏开始'), description: t('在右侧打开空白侧边对话，用这条消息作为第一条消息；不继承本对话上下文，也不进入对话列表。'), submit: t('在侧边栏发送') },
  'side-continue': { title: t('侧边栏继续'), description: t('继承最后一个已结束轮次的上下文，在右侧打开分支并发送这条消息。'), submit: t('在侧边栏发送') },
}

export function SendQueue({
  targetId, agent, threadId, running, resumeDisabled, compact, allowNewThread, contentWidthClassName = 'max-w-3xl', editingId, onEdit,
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
}) {
  const chat = targetId && threadId ? { targetId, agent, threadId } : null
  const key = chat ? pendingSendKey(chat) : null
  const pending = useCodex((state) => key ? state.pendingSends[key] : undefined)
  const pendingSteers = useCodex((state) => key ? state.pendingSteers[key] : undefined)
  const cwd = useCodex((state) => state.currentTargetId === targetId ? state.currentCwd : null)
  const view = useCodex((state) => targetId && threadId
    ? state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId] : undefined)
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
  if (!chat || (!pending?.length && !pendingSteers?.length)) return null

  const canSteer = running && turnSteerBlock(agent, view) === null
  const canContinue = canContinueQueued(agent)
  const hasFinishedTurn = !!view?.turns?.some((turn) => turn.outcome)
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
  const destinationBlocked = continuing && (!canContinue || !hasFinishedTurn)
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
        className={`qn-composer-surface mx-auto px-3 py-2 text-ui-sm shadow-(--qn-card-shadow) ${contentWidthClassName}`}
      >
        {!!pendingSteers?.length && (
          <ul aria-label={t('等待确认的引导消息')} className="qn-scroll max-h-32 space-y-0.5 overflow-auto">
            {pendingSteers.map(({ id, text, input }) => (
              <li key={id} className="rounded-md bg-qn-fg/5 px-2 py-1">
                <QueueMessageContent text={text} input={input} targetId={chat.targetId} cwd={cwd} />
                <div role="status" className="flex items-center gap-1.5 text-qn-muted">
                  <CornerDownRight size={12} aria-hidden />{t('引导已发送，等待 {agent} 确认读取', { agent: agentLabel(agent) })}
                </div>
              </li>
            ))}
          </ul>
        )}
        {!!pending?.length && (
          <div className={`flex items-center gap-1.5 text-qn-muted ${pendingSteers?.length ? 'mt-2' : ''}`}>
            <ListEnd size={14} /> {t('排队消息（{count}）', { count: pending.length })}
          </div>
        )}
        {!!pending?.length && <ul className="qn-scroll mt-1 max-h-32 space-y-0.5 overflow-auto">
          {pending.map((item) => {
            const editing = editingId === item.id
            return (
              <li key={item.id} aria-current={editing || undefined} className={`rounded-md px-2 ${editing ? 'bg-qn-accent/10' : 'bg-qn-fg/5'}`}>
                <div className="flex min-h-7 items-center gap-1.5">
                  <QueueMessageContent text={item.text} input={item.input} targetId={chat.targetId} cwd={cwd} compact={item.compact} />
                  {editing && <span className="shrink-0 text-qn-accent">{t('编辑中')}</span>}
                  {item.sending && <span role="status" className="shrink-0 text-qn-muted">{t('发送中…')}</span>}
                  {!editing && item.error && (
                    <button
                      type="button"
                      disabled={running || resumeDisabled || item.sending}
                      className="shrink-0 rounded px-1 text-qn-accent hover:underline disabled:opacity-40"
                      onClick={() => retry(chat)}
                    >
                      {t('继续发送')}
                    </button>
                  )}
                  {!editing && !item.sending && !item.compact && canSteer && !isSlashInput(agent, item.input) && (
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-qn-accent hover:underline"
                      data-qn-tip={agent === 'claude' ? t('本轮结束时可能进入下一轮') : t('补充到当前一轮')}
                      onClick={() => void steer(chat, item.id)}
                    >
                      <CornerDownRight size={12} aria-hidden />{t('引导')}
                    </button>
                  )}
                  {!editing && !item.sending && !item.compact && running && (
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-qn-accent hover:underline"
                      data-qn-tip={t('打断当前一轮后立即发送')}
                      onClick={() => void insert(chat, item.id)}
                    >
                      <ListStart size={12} aria-hidden />{t('插入')}
                    </button>
                  )}
                  {!editing && !item.sending && !item.compact && (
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
                      <X size={13} />
                    </IconButton>
                  )}
                </div>
                {item.error && <div role="status" className="wrap-anywhere pb-1 text-qn-warn">{translateMessage(item.error)}</div>}
              </li>
            )
          })}
        </ul>}
      </section>
      {destination && (
        <Modal
          title={destinationText[destination.mode].title}
          description={destinationText[destination.mode].description}
          onClose={closeDestination}
          onCloseAutoFocus={(event) => restoreMenuFocus(event, destination.id)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" disabled={moving} onClick={closeDestination}>{t('取消')}</button>
              <button type="button" className="qn-button disabled:opacity-40" disabled={!moved || moving || destinationBlocked}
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
          {continuing && canContinue && !hasFinishedTurn && (
            <p role="status" className="mt-2 text-ui-sm text-qn-warn">{t('当前还没有已结束的一轮，可用「新对话开始」。')}</p>
          )}
          <p className="mt-2 text-ui-sm text-qn-muted">{t('新对话按权限总控运行，不继承本对话单独设置的访问模式。')}</p>
        </Modal>
      )}
    </div>
  )
}

