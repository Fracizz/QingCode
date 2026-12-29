import { attachmentReferenceText, canSendTerminalQueueItem, isQueueMessage, isTerminalChatSkill, isTerminalCompactCommand, t, terminalImageNames, terminalSkillInvocation, terminalSkillSteerBlock,
  type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerDownRight, CornerUpLeft, GitBranch, ListStart, LoaderCircle, MessageSquarePlus, MoreHorizontal, PanelRightOpen, Pencil, X } from 'lucide-react'
import { useEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from 'react'
import { ChatQueueCard, ChatQueueRow, chatQueueActionClass } from '../../components/ChatQueue'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { Badge, IconButton } from '../../components/ui'
import type { TerminalChatDraft } from './terminalChatDraft'

type Edit = { session: symbol; draft?: TerminalChatDraft; index: number; version: string; item: TerminalQueueItem; original: TerminalQueueItem }
type QueueAction = { label: string; Icon: typeof Pencil; onSelect(): void; disabled?: boolean; hint?: string; pending?: boolean }

type MoreProps = { preview: string; actions: QueueAction[] }
type EditorProps = {
  item: TerminalQueueItem
  busy: boolean
  canSave: boolean
  stale: boolean
  onChange(item: TerminalQueueItem): void
  onSave(): void
  onClose(): void
}

export type TerminalQueueControls = {
  More: ComponentType<MoreProps>
  Remove: ComponentType<{ index: number; disabled: boolean; onClick(): void }>
  Editor: ComponentType<EditorProps>
}

function DesktopMore({ actions }: MoreProps) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('更多操作')} size="sm" tooltip={false} data-qn-tip={t('更多操作')}>
          <MoreHorizontal size={14} aria-hidden />
        </IconButton>
      </MenuTrigger>
      <MenuContent align="end">
        {actions.map(({ label, Icon, disabled, onSelect }) => (
          <MenuItem key={label} icon={<Icon size={14} aria-hidden />} disabled={disabled} onSelect={onSelect}>{label}</MenuItem>
        ))}
      </MenuContent>
    </Menu>
  )
}

const desktopControls: Omit<TerminalQueueControls, 'Editor'> = {
  More: DesktopMore,
  Remove: ({ disabled, onClick }) => <IconButton label={t('移除排队消息')} size="sm" disabled={disabled}
    tooltip={false} data-qn-tip={t('移除排队消息')} onClick={onClick}>
    <X size={13} aria-hidden />
  </IconButton>,
}

/** 与主聊排队消息的「新对话开始 / 新对话继续」一致：start 开空白会话，continue 从当前会话分支。 */
export type TerminalQueueNewChat = { start?: (item: TerminalQueueItem) => void; continue?: (item: TerminalQueueItem) => void }

export function TerminalQueue({ state, controller, draft, hasAttachments, setDraft, sideContinue, newChat, disabled, editor, mobileControls, renderImages }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  hasAttachments: boolean
  setDraft: (text: string) => void
  /** 与主聊一致的「侧边栏继续」：出队后把正文和图片交给侧边对话，没有侧聊能力时不提供。 */
  sideContinue?: (item: TerminalQueueItem) => void
  /** 出队后在新的终端对话里打开，正文和图片填入新对话的输入框，就绪后自动发送。 */
  newChat?: TerminalQueueNewChat
  disabled: boolean
  editor: ReturnType<typeof useTerminalQueueEdit>
  mobileControls?: TerminalQueueControls
  /** 桌面端在正文旁显示缩略图；未提供时用文件名表示正文没有引用的图片。 */
  renderImages?: (item: TerminalQueueItem) => ReactNode
}) {
  const { edit, start } = editor
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = !!(state?.sending || state?.queueBusy || disabled)
  const rowsLocked = locked || !version
  const mobile = !!mobileControls
  const { More, Remove } = mobileControls ?? desktopControls
  const Editor = mobileControls?.Editor
  // 引导和插入要等终端回显后才写回车，期间在原按钮上显示进度；不可用时点按给出原因。
  const [delivering, setDelivering] = useState<{ index: number; mode: 'steer' | 'insert' }>()
  const [notice, setNotice] = useState<{ index: number; text: string }>()
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  if (!items.length && !state?.queueError && !edit) return null

  const explain = (index: number, text: string) => setNotice({ index, text })
  const deliver = async (index: number, queueVersion: string, mode: 'steer' | 'insert') => {
    if (delivering) return
    setNotice(undefined)
    setDelivering({ index, mode })
    try {
      await controller.current?.sendQueuedItem?.(index, queueVersion, mode)
    } finally {
      setDelivering(undefined)
    }
  }

  const change = (next: TerminalQueueItem[]) => {
    if (!version || locked) return false
    return controller.current?.replaceQueue?.(next, version)
  }
  const sortId = (index: number) => JSON.stringify([version, index])
  const move = (from: number, to: number) => {
    const next = items.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    return change(next)
  }
  // 暂时发不出时按钮仍可点按并说明原因，不让它看起来坏掉。
  const sendBlocked = locked ? state?.sending || state?.queueBusy ? t('队列正在同步，请稍候。') : t('当前终端暂时无法输入，请稍后重试。')
    : !state?.writable && !state?.canStashPrompt ? t('当前终端暂时无法输入，请稍后重试或转到终端检查。') : undefined
  const sendFirst = async () => {
    if (sendBlocked) return explain(0, sendBlocked)
    setNotice(undefined)
    if (await controller.current?.sendQueue?.() === false) explain(0, t('消息未发出，已留在队列。请稍后重试或转到终端检查。'))
  }
  const canSendFirst = state?.queuePaused && !state.working && !state.blocked && !state.queueUnverified && !edit
  const queueStatus = (state?.queueError || state?.queueUnverified) && <div className="mb-1 space-y-1 py-1 text-xs text-qn-warn">
    {state?.queueError && <p role="alert" className="w-full wrap-anywhere text-qn-warn">{state.queueError}</p>}
    {state?.queueUnverified && <p role="status" className="wrap-anywhere">{t('上次排队消息可能已送达。请先在终端核对，删除或修改后再发送。')}</p>}
  </div>

  return (
    <>
      {!items.length && state?.queueError && queueStatus}
      {!!items.length && <ChatQueueCard count={items.length} mobile={mobile} sort={{
        rows: items.map((_, index) => ({ id: sortId(index) })),
        // 待核对的消息可能已送达，只调整顺序不能当作已经核对。
        disabled: rowsLocked || !!edit || !!delivering || !!state?.queueUnverified,
        onMove: async (id, anchorId) => {
          const ids = items.map((_, index) => sortId(index))
          await move(ids.indexOf(id), ids.indexOf(anchorId))
        },
      }}
        status={state?.queueBusy && !state.queueUnverified && <span role="status" aria-label={t('正在同步队列…')}>
          <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
        </span>} beforeList={queueStatus}>
        {items.map((item, index) => {
          const { text, images } = item
          const compact = isTerminalCompactCommand(text)
          const thumbnails = images.length > 0 && !compact && renderImages?.(item)
          // 正文里的 [文件名] 已经代表图片，不再重复列出。
          const preview = thumbnails ? text.trim() : [text, ...terminalImageNames(text, images)
            .filter((name) => !text.includes(attachmentReferenceText(name)))].filter(Boolean).join(' · ')
          const liveActions = state?.working && !edit && !compact ? (['steer', 'insert'] as const).map((mode): QueueAction => {
            const steer = mode === 'steer'
            const steerSkill = steer && !images.length && !!terminalSkillInvocation(text)
            const available = steer ? state.canSteer : state.canInsert
            const restriction = !state.queueItemDelivery ? t('当前服务仅能单独发送队列中的唯一一条消息。')
              : steer && images.length && !state.steerImages ? t('电脑上的服务版本不支持带图引导，更新后可用。现在可用「插入」，或等本轮结束自动发送。')
              : steerSkill ? terminalSkillSteerBlock(text, state.skills) : undefined
            const disabled = rowsLocked || !!state.queueUnverified || !!restriction || !available ||
              !canSendTerminalQueueItem(item, mode, !!state.steerImages, !!state.pathMessages)
            const reason = restriction ?? (state.queueUnverified ? t('请先在终端核对上次排队消息。')
              : rowsLocked ? t('队列正在同步，请稍候。')
              : steer ? t('Claude 正在写入或等待操作，暂时无法引导。可稍后重试，或等本轮结束自动发送。') : t('当前无法插入'))
            const hint = disabled ? reason
              : steerSkill ? t('以「请使用 /技能名」补充到本轮，由 Claude 决定何时调用；要立即执行请用「插入」')
              : steer ? t('补充到 Claude 正在进行的一轮；Claude 已在收尾时会进入下一轮') : t('打断当前一轮后立即发送')
            const pending = delivering?.index === index && delivering.mode === mode
            return { label: pending ? (steer ? t('正在引导…') : t('正在插入…')) : steer ? t('引导') : t('插入'),
              Icon: pending ? LoaderCircle : steer ? CornerDownRight : ListStart, disabled, hint, pending,
              onSelect: () => {
                // 不可用时说明原因，避免点击后毫无反应。
                if (disabled) return explain(index, reason)
                if (version) void deliver(index, version, mode)
              } }
          }) : []
          const actions: QueueAction[] = [{ label: t('重新编辑'), Icon: Pencil, onSelect: () => void start(index) }]
          if (!images.length && !compact) actions.push({
            label: t('取回排队消息'), Icon: CornerUpLeft, disabled: !!draft || hasAttachments,
            onSelect: async () => {
              if (await change(items.filter((_, i) => i !== index))) setDraft(text)
            },
          })
          for (const [mode, label, Icon, open] of [
            ['start', t('新对话开始'), MessageSquarePlus, newChat?.start],
            ['continue', t('新对话继续'), GitBranch, newChat?.continue],
          ] as const) {
            if (!newChat || compact) break
            actions.push({
              label, Icon, disabled: !open,
              hint: open ? t('移到新对话并直接发送') : mode === 'continue' ? t('当前对话不支持创建分支') : t('当前无法新建对话'),
              onSelect: async () => {
                if (open && await change(items.filter((_, i) => i !== index))) open(item)
              },
            })
          }
          // 侧聊输入框是独立的，不受主草稿影响，图片已在目标机上，随正文一起带过去。
          if (sideContinue && !compact) actions.push({
            label: t('侧边栏继续'), Icon: PanelRightOpen, hint: t('移到侧边对话并直接发送'),
            onSelect: async () => {
              if (await change(items.filter((_, i) => i !== index))) sideContinue(item)
            },
          })
          if (index > 0) actions.push({ label: t('上移排队消息'), Icon: ArrowUp, onSelect: () => void move(index, index - 1) })
          if (index + 1 < items.length) actions.push({ label: t('下移排队消息'), Icon: ArrowDown, onSelect: () => void move(index, index + 1) })
          // 队列跨端更新后关掉旧菜单，避免原索引已指向另一条消息。
          return <ChatQueueRow key={sortId(index)} sortId={sortId(index)} mobile={mobile} editing={edit?.index === index && !editor.stale}
            footer={notice?.index === index && <p role="status" className="px-0.5 pb-1 text-ui-xs text-qn-warn wrap-anywhere">{notice.text}</p>} actions={<>
            {!mobile && edit?.index === index && !editor.stale && <Badge>{t('编辑中')}</Badge>}
            {index === 0 && canSendFirst && <button type="button" className={mobile ? 'qn-button qn-button-ghost qn-queue-steer' : chatQueueActionClass}
              aria-disabled={!!sendBlocked} onClick={() => void sendFirst()}>{t('立即发送')}</button>}
            {(mobile ? liveActions.slice(0, 1) : liveActions).map(({ label, Icon, hint, disabled, pending, onSelect }, order) => (
              <button key={order} type="button" className={mobile ? 'qn-button qn-button-ghost qn-queue-steer' : chatQueueActionClass}
                disabled={mobile && disabled} aria-disabled={disabled} aria-busy={pending || undefined}
                aria-description={mobile ? hint : undefined} data-qn-tip={mobile ? undefined : hint} onClick={onSelect}>
                {!mobile && <Icon size={12} className={pending ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden />}{label}
              </button>
            ))}
            <More preview={preview} actions={[
              ...(mobile ? liveActions : []),
              ...actions.map((action) => ({ ...action, disabled: rowsLocked || !!edit || action.disabled })),
            ]} />
            <Remove index={index} disabled={rowsLocked || !!edit} onClick={() => void change(items.filter((_, i) => i !== index))} />
          </>}>
            {thumbnails ? <div className="flex min-w-0 items-center gap-1.5">
              {preview && <span className="min-w-0 truncate" data-qn-tip={preview} data-qn-tip-align="start" data-qn-tip-size="compact">{preview}</span>}
              <div className={`flex shrink-0 flex-wrap gap-1 py-0.5 ${preview ? 'max-w-1/2' : 'max-w-full'}`}>{thumbnails}</div>
            </div> : <p className="min-w-0 flex-1 truncate" data-qn-tip={mobile ? undefined : preview} data-qn-tip-size="compact">{compact
              ? <><code className="qn-inline-code">/compact</code>{text.trim().slice('/compact'.length)}</> : preview}</p>}
          </ChatQueueRow>
        })}
      </ChatQueueCard>}
      {edit && Editor && <Editor item={edit.item} busy={!!state?.queueBusy} stale={editor.stale} canSave={editor.canSave}
        onChange={editor.change} onSave={() => void editor.save()} onClose={editor.cancel} />}
    </>
  )
}

/** 移动端对话弹层和桌面原输入框用相同的版本锁与编辑内容。 */
export function useTerminalQueueEdit(state: TerminalChatState | null, controller: RefObject<TerminalChatController | null>, disabled: boolean) {
  const [edit, setEdit] = useState<Edit>()
  const reserving = useRef(false)
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = disabled || !!state?.sending || !!state?.queueBusy
  const stale = !!edit && edit.version !== version
  const canSave = !!(edit && !locked && !stale && isQueueMessage(edit.item.text, edit.item.images,
    { pathMessages: !!state?.pathMessages, allowCompact: state?.queueCompact, allowSkill: state?.queueSkills && (isTerminalChatSkill(edit.item.text, state.skills) ||
      terminalSkillInvocation(edit.item.text) === terminalSkillInvocation(edit.original.text)) }) &&
    (edit.item.text !== edit.original.text || edit.item.images.length !== edit.original.images.length ||
      edit.item.images.some((path, index) => path !== edit.original.images[index])))

  async function start(index: number) {
    const current = controller.current
    const item = items[index]
    if (!version || locked || edit || reserving.current || !current || !item) return
    // 编辑前预留原版本，确认前保留用户正在写的主草稿。
    reserving.current = true
    try {
      const reserved = await current.beginQueueEdit?.(version)
      if (reserved && controller.current === current) setEdit({ session: Symbol(), index, version: reserved, item, original: item })
    } finally {
      reserving.current = false
    }
  }

  // 上传完成前可能已取消或重新打开同一行，回写只属于发起上传的那次编辑。
  function update(change: (current: Edit) => Edit) {
    setEdit((current) => current && current.session === edit?.session ? change(current) : current)
  }

  function change(item: TerminalQueueItem) {
    update((current) => ({ ...current, item }))
  }

  function cancel() {
    if (state?.queueBusy) return
    if (edit && !stale) void controller.current?.finishQueueEdit?.(undefined, edit.version)
    setEdit(undefined)
  }

  async function save() {
    if (!edit || !canSave) return
    const next = items.map((item, index) => index === edit.index ? edit.item : item)
    if (await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }

  async function remove() {
    if (!edit || stale || locked) return
    const next = items.filter((_, index) => index !== edit.index)
    if (await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }

  return { edit, start, change, update, cancel, save, remove, canSave, stale }
}
