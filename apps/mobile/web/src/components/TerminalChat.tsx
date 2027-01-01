import { searchAddress } from '@qn/codex-client'
import { TerminalHistoryLoading, TerminalLive, useBriefly, useTerminalQuestion } from '../../../../desktop/src/renderer/src/features/terminal/TerminalLive'
import { subscribeTerminalEvents } from '../terminalEvents'
import { TerminalQueue, useTerminalQueueEdit, type TerminalQueueNewChat } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { useTerminalHistoryFill } from '../../../../desktop/src/renderer/src/features/terminal/useTerminalHistoryFill'
import { useTerminalHistory } from '../../../../desktop/src/renderer/src/features/terminal/TerminalHistoryActions'
import { useRevisionSlashDraft } from '../../../../desktop/src/renderer/src/features/composer/useMessageRevision'
import { terminalDelivery } from '../../../../desktop/src/renderer/src/features/terminal/terminalDelivery'
import { TerminalCommandPanel } from '../../../../desktop/src/renderer/src/features/terminal/TerminalCommandPanel'
import { useTerminalBackgroundTasks } from '../../../../desktop/src/renderer/src/features/terminal/useTerminalBackgroundTasks'
import { Composer } from './Composer'
import {
  backgroundTaskKey, isTerminalComposerCommand, isTerminalChatSkill, separateTerminalSkillArgs, isTerminalCompactCommand, agentLabel, agentPlaceholder, cachedTerminalChatState, canResumeTerminalDraft, createTerminalChat,
  composeAttachmentText, inlineAttachmentPaths, orderReferencedImages, inputHistory, removePlaceholder, retainDraftAttachments, splitDraftQuotes, canCompleteTerminalSkill, isTerminalDirective, isTerminalLiveText,
  addDraftQuote, isQueueMessage, joinDraftQuotes, t, terminalChatItems, terminalChatTimeline, terminalCompactAction, terminalStatusLabel,
  takeTerminalDraft, terminalForkPoints, terminalPermissionLabel, terminalSkillMessage, terminalSendWaitMessage, terminalSubmittingId,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState, type TerminalPermissionMode,
} from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { isAgentKind } from '../agents'
import { readChatFont } from '../chatFont'
import { terminalReplyProgress } from '../chatGroups'
import { getGateway, serverRpc } from '../client'
import { imageDataUrl } from '../fileLinks'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { parseFsRead, viewKind } from '../viewer'
import { AccessModePicker } from './AccessModePicker'
import { mobileTerminalQueueControls, QueueAttachments, type QueueUploadTarget } from './ChatQueueActions'
import { ChatReadingArea } from './ChatReadingArea'
import { ChatSurface } from './ChatSurface'
import { ContextUsage } from './ContextUsage'
import { ModelPicker } from './ModelSheet'
import { sandboxImageLoader } from '../sandboxImages'
import { useApp } from '../store'
import { takeTerminalAutoSend, type TerminalChatDraft } from '../terminalChatDraft'
import { TerminalLaunchSending } from '../terminalLaunch'
import { useRememberTerminalModel } from '../terminalModelPrefs'
import { toast } from '../toast'
import type { Project } from '../types'
import { hasWorkspaceTitle } from '../workspace'
import { TranscriptRows } from './ChatTranscript'
import { canPreviewMessageImage, SandboxImageLoaderContext } from './MessageMarkdown'
import { BackgroundTasksSheet } from './BackgroundTasks'
import { TerminalTasksDock } from './StatusDock'
import { ApprovalDock } from './PendingApprovals'
import { RunStrip } from './RunStrip'
import { TurnSummary } from './TurnSummary'
import type { FileActions } from './MessageItem'
import { Loading, Note } from './ui'
import { useChatScroll } from './useChatScroll'

const emptyDraft: TerminalChatDraft = { text: '', images: [] }
const emptyItems: ItemView[] = []

export function TerminalChat({
  desktopId, project, info, sessionId, visible, ready, terminalWritable, attaching = false, readScreen, screenSeq, subscribeScreen, repaintScreen, draft = emptyDraft, setDraft, input,
  historyScope, closeHistory, openFind, inline, onInline, onTerminal, onUnsupported, onHistoryReady, onContinueInNewChat, queueNewChat, onStartupSettled, uploading, pickImages, onFiles, uploadImages,
}: {
  openFind: RefObject<(() => void) | null>
  historyScope: string
  closeHistory?: () => void
  desktopId: string
  project: Project
  info: TermInfo
  sessionId: string
  visible: boolean
  ready: boolean
  terminalWritable: boolean
  /** 正在接回终端。暂时不可写，但屏幕和状态很快恢复，已显示的审批与提问卡片不撤下。 */
  attaching?: boolean
  readScreen: () => string[] | null
  screenSeq: () => number
  subscribeScreen?: TerminalChatRpc['subscribeScreen']
  repaintScreen?: TerminalChatRpc['repaintScreen']
  draft?: TerminalChatDraft
  setDraft: (update: (current: TerminalChatDraft) => TerminalChatDraft) => void
  input: RefObject<HTMLTextAreaElement | null>
  inline: boolean
  onInline: () => void
  onTerminal: () => void
  onUnsupported: () => void
  onHistoryReady: (sessionId: string | undefined) => void
  onContinueInNewChat?: (forkAt?: string) => void
  queueNewChat?: TerminalQueueNewChat
  onStartupSettled?: () => void
  uploading: boolean
  pickImages?: (edit?: QueueUploadTarget) => void
  /** 浏览器里粘贴或拖入输入框的文件 */
  onFiles?: (files: File[], edit?: QueueUploadTarget) => void
  /** 编辑重发历史消息时上传原图，返回目标机路径。 */
  uploadImages?: (files: File[]) => Promise<string[]>
}) {
  const { termId } = info
  const { id, targetId } = project
  const fingerprint = useApp((s) => s.connections.find((connection) => connection.id === desktopId)?.fp)
  const historyKey = JSON.stringify([desktopId, fingerprint, targetId, id, termId, sessionId, info.startedAt])
  const [chatFont] = useState(readChatFont)
  const [state, setState] = useState<TerminalChatState | null>(() => cachedTerminalChatState(historyKey))
  // 与主聊天发送后一样，会话里确认的模型或强度切换成为下次新建 Claude 终端对话的默认。
  useRememberTerminalModel(desktopId, targetId, sessionId, state)
  const waitingForNewChat = !!onStartupSettled && (!state || state.loading || state.starting)
  useEffect(() => {
    if (onStartupSettled && !waitingForNewChat) onStartupSettled()
  }, [onStartupSettled, waitingForNewChat])
  const hasUser = state?.history?.hasUser
  useEffect(() => { onHistoryReady(hasUser ? sessionId : undefined) }, [hasUser, sessionId, onHistoryReady])
  const [action, setAction] = useState<'send' | 'stop' | null>(null)
  // 引导和插入不占用 action，单独记一笔；草稿放回输入框之后才算本次发送结束。
  const [liveSending, setLiveSending] = useState(false)
  const reportSending = useContext(TerminalLaunchSending)
  const sendToken = useMemo(() => ({ termId, sessionId, kind: info.agent?.kind }), [termId, sessionId, info.agent?.kind])
  const sendingNow = !!state?.sending || action === 'send' || liveSending
  // 离开终端页时仍在发送，页面转入后台继续核对与投递，结束后再卸载。
  useLayoutEffect(() => { reportSending?.(sendToken, sendingNow) }, [reportSending, sendToken, sendingNow])
  useLayoutEffect(() => () => reportSending?.(sendToken, false), [reportSending, sendToken])
  const [actionError, setActionError] = useState<string | null>(null)
  const [rejectedCommand, setRejectedCommand] = useState<string>()
  const [skillRetry, setSkillRetry] = useState<TerminalChatDraft>()
  const [quoteDraft, quote] = useState<string | null>(null)
  const addAnnotation = (text: string, comment: string) => setDraft((current) => {
    const annotations = current.annotations ?? []
    const id = String(Number(annotations.at(-1)?.id ?? -1) + 1)
    return { ...current, annotations: addDraftQuote(annotations, { id, quote: text, comment }) }
  })
  const [composing, setComposing] = useState(false)
  const controller = useRef<TerminalChatController | null>(null)
  const actionPending = useRef(false)
  // CLI 把图片依次放在正文前面，并附上各自的文件路径。按引用顺序粘贴，模型直接对应，不追加附图编号。
  const orderedImages = orderReferencedImages(draft.text, draft.images)
  // 技能的图片写成正文里的路径引用，引用接在参数后面，保证 /技能名 位于开头。
  const skillMessage = (skills: TerminalChatState['skills']) => terminalSkillMessage(
    separateTerminalSkillArgs(inlineAttachmentPaths(draft.text, draft.images), skills), draft.annotations ?? [], skills)
  const skillBody = skillMessage(state?.skills)
  const skill = skillBody !== undefined
  const imagePaths = skill ? [] : orderedImages.map(({ path }) => path)
  const unsupported = useRef(onUnsupported)
  unsupported.current = onUnsupported
  const view = useRef<HTMLDivElement>(null)
  const syncChatVisibility = useEffectEvent((chat: TerminalChatController) => {
    // 弱网断线或终端正在接回时，用户仍停留在聊天，正在进行的发送等恢复后继续。
    chat.setConnection?.(visible && !document.hidden, ready && terminalWritable)
    // 切到原始终端或开启后台连接退到后台时，仍连着可写的终端就继续代发排队消息。
    chat.setVisible?.(visible && ready && !document.hidden, ready && terminalWritable)
  })

  useEffect(() => {
    let active = true
    const request = <T,>(method: 'mobile.term.chatRead' | 'mobile.term.chatInput', params: Record<string, unknown>): Promise<T> =>
      projectRpc<T>({ id, targetId }, method, params, desktopId).catch((error: unknown) => {
        const code = errorCode(error)
        // 旧网关只暴露终端 RPC，目标机也可能仍运行旧版本服务。
        if (active && (['method', 'unknown_method', 'method_not_found', '-32601'].includes(code)
          || (code === 'forbidden' && friendlyError(error, '') === t('该方法不在手机网关白名单内')))) unsupported.current()
        throw error
      })
    const rpc: TerminalChatRpc = {
      screenSeq,
      subscribeScreen,
      repaintScreen,
      subscribe: (receive) => subscribeTerminalEvents(desktopId, (event) => {
        if (event.targetId === targetId && event.projectId === id) receive(event.name, event.payload)
      }),
      queue: (params) => projectRpc({ id, targetId }, 'mobile.term.chatQueue', params, desktopId),
      read: (params) => request('mobile.term.chatRead', params),
      input: (params) => request('mobile.term.chatInput', params),
      restart: (params) => projectRpc({ id, targetId }, 'mobile.term.chatRestart', params, desktopId),
    }
    const current = createTerminalChat(rpc, readScreen, (next) => { if (active) setState(next) }, { termId, sessionId }, historyKey)
    controller.current = current
    syncChatVisibility(current)
    current.start()
    return () => {
      active = false
      controller.current = null
      current.dispose()
    }
  }, [desktopId, id, targetId, termId, sessionId, historyKey, readScreen, screenSeq, subscribeScreen, repaintScreen])

  useEffect(() => {
    const current = controller.current
    if (!current) return
    // 切换视图、退到后台或断线时暂停提交，保留同一控制器的历史和滚动位置。
    const updateVisibility = () => syncChatVisibility(current)
    updateVisibility()
    document.addEventListener('visibilitychange', updateVisibility)
    return () => document.removeEventListener('visibilitychange', updateVisibility)
  }, [desktopId, id, targetId, termId, sessionId, readScreen, visible, ready, terminalWritable])

  useLayoutEffect(() => {
    const focused = document.activeElement
    if (!visible && focused instanceof HTMLElement && view.current?.contains(focused)) focused.blur()
  }, [visible])

  const items = useMemo(() => terminalChatItems(state?.items ?? emptyItems, state?.submission, state?.confirmedSteers, state?.liveReply),
    [state?.items, state?.submission, state?.confirmedSteers, state?.liveReply])
  const submittingId = terminalSubmittingId(state)
  const active = !!(state?.working || state?.blocked || info.status?.state === 'blocked')
  const timeline = useMemo(() => terminalChatTimeline(items, active), [items, active])
  const gatewayForks = useApp((s) => s.agentSettings?.terminalForkFromReply === true)
  const forkPoints = new Map(onContinueInNewChat && ready && state
    ? terminalForkPoints(gatewayForks ? state : { ...state, forkFromReply: false }).map(({ replyId, at }) => [replyId, at]) : [])
  const firstId = timeline[0]?.key
  const hasEarlier = state?.hasEarlier === true
  const historyCursor = useMemo(() => hasEarlier ? { turns: firstId ?? sessionId } : null, [hasEarlier, firstId, sessionId])
  const blocked = state?.blocked || info.status?.state === 'blocked'
  const working = state?.working === true
  const name = info.agent ? agentLabel(info.agent.kind) : undefined
  const progress = ready && working && !blocked && !submittingId && !state.error && !state.loading && !state.panel && !state.preview && !state.liveReply && name
    ? terminalReplyProgress(name, items, hasEarlier) : null
  const scroll = useChatScroll({
    chatKey: sessionId, timeline, historyCursor, approvalCount: blocked ? 1 : 0,
    progress, interrupted: false, turnError: state?.error ?? undefined, pendingSteerCount: 0,
    loadEarlierHistory: async (beforeApply) => {
      if (!controller.current) return
      beforeApply()
      await controller.current.earlier()
    },
  })
  const { scrollRef, firstVisible, lastVisible, enterFrom, jumpToLatest } = scroll
  const filling = useTerminalHistoryFill({
    scrollRef, enabled: visible && ready && !state?.loading && !state?.sending, cursor: state?.historyBefore, entries: timeline,
    load: () => controller.current?.earlier(),
  })
  const lastSubmission = useRef<string | undefined>(undefined)
  const submissionId = state?.submission?.item.id
  useLayoutEffect(() => {
    if (!visible || !submittingId || submissionId === lastSubmission.current) return
    lastSubmission.current = submissionId
    jumpToLatest()
  }, [visible, submissionId, submittingId, jumpToLatest])
  // 用户在 QingCode 选了不信任的项目，不在聊天里提供 Claude 的信任选项。
  const decision = visible && ready && (terminalWritable || attaching) && !(project.trusted === false && state?.decision?.trust) ? state?.decision : undefined
  const respond = (value: string) => {
    if (decision && terminalWritable) void controller.current?.respond?.(decision, value)
  }
  // 终端状态先于聊天回读到达。稍等卡片，不先闪一下「转到终端」的提示。
  const awaitingCard = useBriefly(ready && !!state && !state.blocked && info.status?.state === 'blocked' && info.status.kind !== 'auth')
  const question = useTerminalQuestion({
    scope: historyKey, decision, state, mobile: true, latest: jumpToLatest, onTerminal,
    respond,
  })
  const delivery = useMemo(() => active ? undefined : terminalDelivery(state).view, [active, state])
  const canInput = visible && ready && terminalWritable && !blocked
  const queueDisabled = !canInput || uploading || composing || !!action
  // 与点开图片查看走同一个只读接口，项目外的文件由电脑端网关按原规则拒绝。
  const loadQueueImage = useCallback(async (path: string) => {
    const { activeId, connections } = useApp.getState()
    const connection = activeId === desktopId ? connections.find((entry) => entry.id === desktopId) : undefined
    if (!connection) return null
    const file = parseFsRead(await serverRpc(connection, { targetId, method: 'fs.read', params: { path, encoding: 'base64' } }), path)
    if (!file || file.truncated || viewKind(file) !== 'image') return null
    const src = imageDataUrl(file.content, path)
    return canPreviewMessageImage(src) ? src : null
  }, [desktopId, targetId])
  const connection = useApp((s) => s.activeId === desktopId ? s.connections.find((entry) => entry.id === desktopId) : undefined)
  const loadImage = useMemo(() => connection ? sandboxImageLoader(getGateway(), connection, targetId) : null, [connection, targetId])
  const queueEdit = useTerminalQueueEdit(state, controller, queueDisabled)
  const revisionScope = JSON.stringify(['terminal', desktopId, id, targetId, termId, sessionId])
  const history = useTerminalHistory({
    state, controller, pending: actionPending, enabled: canInput && !uploading,
    scope: revisionScope, uploadImages,
    onSent: jumpToLatest, onTerminal: onInline, onError: setActionError,
  })
  const canCommand = canInput && state?.writable && !working && !uploading && !action && !state.sending
  const modelDisabled = !canCommand && !(working && canInput && state?.writable)
  const compactAction = uploading || action ? { willQueue: false, blocked: t('请先等待当前操作结束') }
    : terminalCompactAction(state, canInput)
  const sendingMessage = action === 'send' || (action !== 'stop' && state?.sending && !state.permissionTarget)
  // 仅在投递边界将引用卡转为 CLI 正文，引用中的斜杠命令始终保留引文前缀。
  // 图片标签还原为完整文件名。
  const message = skillBody ?? separateTerminalSkillArgs(
    joinDraftQuotes(draft.annotations ?? [], composeAttachmentText(draft.text, draft.images, []), []), state?.skills)
  // 以 `/目录/文件` 开头的正文是普通消息，CLI 不会当成命令。
  const directive = isTerminalDirective(message, state?.pathMessages)
  const slashDraft = directive && message.trimStart().startsWith('/')
  // 编辑稿也可能是技能调用，重发前同样要拿到当前 PTY 的技能列表。
  const revisionSlash = useRevisionSlashDraft(revisionScope)
  const loadSkills = visible && ready && (slashDraft || canCompleteTerminalSkill(draft.text, state?.pathMessages) || revisionSlash) && !state?.sending
  useEffect(() => {
    if (loadSkills) void controller.current?.loadSkills?.()
  }, [loadSkills, desktopId, id, targetId, termId, sessionId, info.agentCwd, readScreen])
  const command = skill || (!draft.images.length && isTerminalComposerCommand(message.trim(), state))
  const unsupportedCommand = !command && directive
  // 技能和压缩与普通消息一样，终端留有草稿时由 CLI 先暂存再恢复。
  const canStash = state?.canStashPrompt && (!command || skill || isTerminalCompactCommand(message))
  const canResume = canResumeTerminalDraft(state, message, imagePaths)
  const sendReady = !!(state?.writable || canResume || canStash)
  // 暂时读不到输入框也允许点发送，由控制器自动恢复并重新核对，发不出时说明原因并保留草稿。
  const canSend = !unsupportedCommand && !composing && canInput && (sendReady || state?.canAttempt) && !action && !working && !state?.sending && !uploading && Boolean(message.trim() || draft.images.length)

  const queueable = isQueueMessage(message, imagePaths, {
    allowSkill: state?.queueSkills && isTerminalChatSkill(message, state.skills),
    allowCompact: state?.queueCompact && !draft.annotations?.length,
    pathMessages: !!state?.pathMessages,
  })
  const canQueue = !!(working && canInput && state?.canQueue && !state.queueBusy && !state.queueUnverified &&
    !state.sending && !action && !uploading && !composing && queueable)

  const liveText = canQueue && !draft.images.length && !draft.annotations?.length && isTerminalLiveText(message, state?.pathMessages)
  const canSteer = liveText && !!state?.canSteer
  // 技能只能插入：中断后单独提交，不能写进当前轮。
  const canInsert = (liveText || (canQueue && skill)) && !!state?.canInsert
  const hasDraft = Boolean(message.trim() || draft.images.length)
  // 运行中无法排队时说明原因，避免发送键看似可用却没有反应。
  const queueBlockedHint = !hasDraft ? undefined : !queueable && directive
    ? t('命令需等本轮结束后发送。')
    : !state?.canQueue ? t('当前终端无法排队，请等本轮结束后发送。') : undefined

  function recordInput() {
    // 终端聊天把引用和上传的文件路径写在正文里，提取历史时只保留可再次输入的文字。
    const { body } = splitDraftQuotes(draft.text, [])
    const text = body.replace(/@"[^"\n]+"|@\S+/gu, (mention) =>
      mention.includes('/.qingcode/terminal-paste/') ? '' : mention).trimEnd()
    if (!isTerminalDirective(text, state?.pathMessages)) inputHistory.record(historyScope, text, draft.images)
  }

  async function sendDuringTurn(mode: 'queue' | 'steer' | 'insert') {
    const current = controller.current
    if (!current || !canInput || !working || composing || document.hidden || actionPending.current || uploading) return
    if (mode === 'queue' && !canQueue) return
    if (mode === 'steer' && !canSteer || mode === 'insert' && !canInsert) return
    const pendingDraft = mode === 'queue' ? undefined : takeTerminalDraft(draft, emptyDraft, setDraft)
    const clear = () => {
      recordInput()
      if (pendingDraft) pendingDraft.confirm()
      else setDraft((latest) => latest === draft ? emptyDraft : latest)
    }
    actionPending.current = true
    if (mode !== 'queue') setLiveSending(true)
    setActionError(null)
    let accepted = false
    try {
      accepted = !!(mode === 'queue' ? await current.enqueue?.(message, imagePaths) : await current[mode]?.(message, clear))
      if (accepted) clear()
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('发送失败')))
    } finally {
      if (!accepted) pendingDraft?.restore()
      if (controller.current === current) setLiveSending(false)
      actionPending.current = false
    }
  }

  async function compactConversation() {
    if (compactAction.blocked) return
    if (!compactAction.willQueue) return submit('/compact')
    const current = controller.current
    if (!current || document.hidden || actionPending.current) return
    actionPending.current = true
    setActionError(null)
    try {
      await current.enqueue?.('/compact')
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('发送失败')))
    } finally {
      actionPending.current = false
    }
  }

  async function submit(shortcut?: string) {
    if (!shortcut && working) return sendDuringTurn('queue')
    const current = controller.current
    if (!current || document.hidden || actionPending.current) return
    if (shortcut === '/compact' ? compactAction.blocked || compactAction.willQueue : shortcut ? !canCommand : !canSend) return
    actionPending.current = true
    setAction('send')
    setActionError(null)
    // 与普通对话一致：普通消息和技能立即移出输入框，由消息流里的待发送气泡展示进度；其他命令仍等执行结果。
    const pendingDraft = !shortcut && (!command || skill) ? takeTerminalDraft(draft, emptyDraft, setDraft) : undefined
    let sent = false
    try {
      const text = shortcut ?? message
      // CLI 要过一会儿才写出会话记录，先用首条消息占位，返回列表就能看到。
      const listFirstMessage = () => {
        const kind = info.agent?.kind
        if (!info.agent?.newChat || shortcut || (command && !skill) || !isAgentKind(kind) || hasWorkspaceTitle(desktopId, project, kind, sessionId)) return
        useApp.getState().rememberSentThread({ desktopId, targetId, agent: kind, threadId: sessionId }, project.path, message)
      }
      const onLateConfirmation = () => {
        listFirstMessage()
        // 延迟回执只清本次发送的草稿，期间即使改回相同文字也保留用户的新输入。
        // 草稿由终端面板保存，切到其他终端后收到的回执同样要清除放回的原稿。
        recordInput()
        pendingDraft?.confirm()
      }
      const sending = skill && !shortcut ? current.send(text, undefined, onLateConfirmation)
        : shortcut || command ? current.send(text, undefined)
        : draft.images.some(({ preview }) => preview)
          ? current.send(text, imagePaths, onLateConfirmation, orderedImages.map(({ path, preview }) => preview ?? path))
          : current.send(text, imagePaths.length ? imagePaths : undefined, onLateConfirmation)
      sent = await sending
      // 未确认时把原草稿放回空输入框；之后收到延迟回执，onLateConfirmation 仍按同一份草稿清除。
      if (sent && !shortcut) {
        if (command && !skill) {
          setDraft((latest) => latest === draft ? emptyDraft : latest)
          if (controller.current === current) jumpToLatest()
        } else {
          listFirstMessage()
          pendingDraft?.confirm()
          recordInput()
        }
      }
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('发送失败')))
    } finally {
      if (!sent) pendingDraft?.restore()
      if (controller.current === current) setAction(null)
      actionPending.current = false
    }
  }

  // 技能列表可能还没读到或已过期。先重读再判断，是技能就接着发送，避免当成未知命令。
  async function submitUnknownCommand() {
    const current = controller.current
    if (!current || actionPending.current) return
    if (slashDraft) {
      actionPending.current = true
      let skills: TerminalChatState['skills']
      try {
        skills = await current.loadSkills?.()
      } finally {
        actionPending.current = false
      }
      if (controller.current !== current) return
      if (skillMessage(skills) !== undefined) return setSkillRetry(draft)
    }
    setRejectedCommand(message)
  }
  // 新列表渲染后才能按技能发送。只试一次，等待期间改过草稿就不再代发。
  const retrySkill = useEffectEvent(() => {
    if (!skillRetry) return
    setSkillRetry(undefined)
    if (skillRetry === draft && skill && !document.hidden) void submit()
  })
  useEffect(() => { retrySkill() }, [skillRetry])

  // 排队消息「新对话开始 / 新对话继续」与主聊一致直接发送。新 CLI 启动要几秒，正文先显示在输入框，可写后再发出。
  const autoSendReady = (canSend && sendReady) || canQueue
  const autoSend = useEffectEvent(() => {
    if (!autoSendReady || document.hidden || actionPending.current || !takeTerminalAutoSend(draft)) return
    void submit()
  })
  useEffect(() => { autoSend() }, [autoSendReady, draft])
  useEffect(() => {
    // 就绪时页面可能在后台，回到前台后补发。
    const resume = () => autoSend()
    document.addEventListener('visibilitychange', resume)
    return () => document.removeEventListener('visibilitychange', resume)
  }, [])

  async function stop() {
    const current = controller.current
    if (!current || !canInput || !working || document.hidden || actionPending.current) return
    actionPending.current = true
    setAction('stop')
    setActionError(null)
    try {
      await current.stop()
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('无法中断当前轮次')))
    } finally {
      if (controller.current === current) setAction(null)
      actionPending.current = false
    }
  }

  async function setPermissionMode(mode: TerminalPermissionMode) {
    const chat = controller.current
    if (!chat || !canCommand || !state?.canCyclePermission || document.hidden || actionPending.current) return
    setActionError(null)
    // 重启后能否进入完全访问以 CLI 底栏为准，这里不提前提示成功。
    const restarting = mode === 'fullAccess' && state.fullAccessRestart
    if (await chat.setPermissionMode(mode) && controller.current === chat && !restarting) {
      toast(t('权限模式已切换为{mode}', { mode: terminalPermissionLabel(mode) }))
    }
  }

  const cwd = info.agentCwd ?? info.cwd
  const fileActions = useMemo<FileActions>(() => {
    const terminal = { targetId, cwd }
    return {
      cwd,
      openFile: (location) => void useApp.getState().openFile(location, terminal),
      openDiff: (path, diff) => void useApp.getState().openDiff({ path, diff }, terminal),
      annotateDiff: quote,
    }
  }, [targetId, cwd, quote])

  const terminalMessage = terminalStatusLabel(info.status)
  const blockedMessage = info.status?.state === 'blocked' ? terminalMessage : state?.notice
  const [tasksOpen, setTasksOpen] = useState(false)
  const background = useTerminalBackgroundTasks({
    tasks: state?.backgroundTasks, items, sessionId, processStartedAt: state?.processStartedAt ?? info.startedAt, connected: ready, onTerminal,
    onStop: visible && terminalWritable && state?.canStopTask ? async (id) => await controller.current?.stopTask?.(id) ?? false : undefined,
  })
  const stopTask = background?.stopTask

  const empty = ready && !waitingForNewChat && !!state && !state.loading && !items.length && !hasEarlier && !working && !blocked && !state.error &&
    !state.notice && !state.picker && !state.panel
  return (
    <ChatSurface surfaceRef={view} className="qn-terminal-chat" font={chatFont} inert={!visible} covered={!visible && !inline}
      reading={<ChatReadingArea searchKey={searchAddress(desktopId, targetId, info.agent?.kind, sessionId)} openRef={openFind} chatKey={sessionId} visible={visible} items={items} entries={timeline} scroll={scroll}
        cursor={state?.historyBefore} hasEarlier={hasEarlier && !filling} offline={!ready} loadEarlier={async () => { await controller.current?.earlier() }}
        label={t('终端聊天')} onQuote={quote}
        empty={empty && !background}
        status={<TerminalTasksDock key={`dock:${sessionId}`} scrollRef={scrollRef} count={background?.tasks.length ?? 0}
          open={tasksOpen} onOpen={() => setTasksOpen(true)} />}>
        <SandboxImageLoaderContext.Provider value={loadImage}>
          <TranscriptRows chatKey={sessionId} fileActions={fileActions} timeline={timeline} firstVisible={firstVisible}
            lastVisible={lastVisible} enterFrom={enterFrom} agentName={name} onQuote={quote} onReply={(text) => {
              addAnnotation(text, '')
              input.current?.focus()
            }} messageOptions={(item) => {
              const actions = history.message(item)
              return {
                onResend: actions.onEdit, imageSupport: actions.imageSupport, resendNote: actions.editNote, revisionScope: actions.revisionScope,
                onOpenRewindMenu: actions.onEdit && history.rewind, continueAction: actions.continueAction, retryAction: actions.retryAction,
                submission: item.id === submittingId ? {} : undefined,
                onFork: onContinueInNewChat && forkPoints.has(item.id) ? () => onContinueInNewChat(forkPoints.get(item.id)) : undefined,
              }
            }}>
            {visible && ready && !onStartupSettled && (!state || state.loading) && !items.length && <TerminalHistoryLoading />}
            {ready && lastVisible === timeline.length && (question?.record ?? (!decision && <TerminalLive mobile state={state}
              onCloseSide={canInput ? () => void controller.current?.closeSideQuestion?.() : undefined}
              onTerminal={onTerminal} />))}
            {delivery && ready && lastVisible === timeline.length && <TurnSummary view={delivery} actions={fileActions} />}
            {(actionError || state?.error || info.status?.state === 'error' && terminalMessage) && (
              <Note message={actionError || state?.error || terminalMessage || ''} tone="error" actionLabel={t('转到终端')} onAction={onTerminal} />
            )}
          </TranscriptRows>
        </SandboxImageLoaderContext.Provider>
      </ChatReadingArea>}
      status={<>
        {progress && <RunStrip text={progress} />}
        {visible && tasksOpen && <BackgroundTasksSheet onClose={() => setTasksOpen(false)} state={{
          tasks: background?.tasks ?? [], items, agent: 'claude', ready,
          stopping: new Set(background?.tasks.filter((task) => background.stopping(task)).map(backgroundTaskKey)),
          stop: stopTask && (async (task) => { await stopTask(task) }),
          onTerminal: () => { setTasksOpen(false); onTerminal() },
        }} />}
      </>}
      queue={<QueueAttachments value={{ load: loadQueueImage, pickImages, onFiles, uploading, available: canInput, skills: state?.skills }}>
        <TerminalQueue state={state} controller={controller} draft={message} mobileControls={mobileTerminalQueueControls} newChat={queueNewChat}
          hasAttachments={!!draft.images.length} editor={queueEdit}
          disabled={queueDisabled}
          setDraft={(text) => {
            setDraft((current) => ({ ...current, text: [current.text, text].filter(Boolean).join('\n\n') }))
            input.current?.focus()
          }} /></QueueAttachments>}
      notices={<>
        {state?.permissionTarget && <Loading text={t('正在切换到「{mode}」…', { mode: terminalPermissionLabel(state.permissionTarget) })} />}
        {state?.slowSend && <Note message={terminalSendWaitMessage(state)} actionLabel={t('停止等待')} onAction={() => controller.current?.stopWaiting?.()} />}
        {working && !blocked && !canQueue && !unsupportedCommand && queueBlockedHint && !state?.queueBusy && !state?.queueUnverified &&
          <p role="status" className="mb-1 break-words text-sm text-qn-muted">{queueBlockedHint}</p>}
        {!decision && !awaitingCard && (blocked
          ? <Note tone="warn" message={blockedMessage || t('请在终端处理等待中的操作。')} actionLabel={t('转到终端')} onAction={onTerminal}
            extraAction={ready && terminalWritable && info.status?.kind !== 'auth' && <button type="button" className="qn-note-action" onClick={onInline}>{t('在此处理')}</button>} />
          : state?.notice && <Note message={state.notice} actionLabel={t('转到终端')} onAction={onTerminal} />)}
        {!blocked && <TerminalCommandPanel state={state} controller={controller}
          disabled={!canInput || uploading || composing || !!action} />}
      </>}
      questions={question ? question.panel : decision && <ApprovalDock>
        <TerminalLive mobile state={state} onTerminal={onTerminal}
          onRespond={respond} />
      </ApprovalDock>}
      composer={<Composer draftKey={sessionId} resizeHint={empty} text={draft.text} agent="claude" project={project} placeholder={agentPlaceholder('claude')}
          onChangeText={(text) => setDraft((current) => ({
            ...current, text, images: retainDraftAttachments(current.text, text, current.images),
          }))}
          annotations={draft.annotations ?? []} quoteDraft={quoteDraft} onCancelQuote={() => quote(null)}
          onConfirmQuote={(text, comment) => {
            addAnnotation(text, comment)
            quote(null)
          }}
          onUpdateAnnotation={(id, comment) => setDraft((current) => ({
            ...current, annotations: current.annotations?.map((item) => item.id === id ? { ...item, comment } : item),
          }))}
          onRemoveAnnotation={(id) => setDraft((current) => ({
            ...current, annotations: current.annotations?.filter((item) => item.id !== id),
          }))}
          historyScope={historyScope} historyDialog={closeHistory ? { onClose: closeHistory } : undefined}
          compact={!!decision && !question} running={working && !blocked} sending={!!sendingMessage && !submittingId} interrupting={action === 'stop'} onInterrupt={() => void stop()}
          continueAction={!hasDraft && !quoteDraft ? history.continueAction : undefined}
          canSteer={canSteer}
          onOpenSkill={(path) => fileActions.openFile({ path })}
          planMode={state?.permissionMode === 'plan' ? {
            disabled: !canCommand || !state.canCyclePermission,
            onExit: () => void setPermissionMode('default'),
          } : undefined}
          terminal={{
            input, desktopId, state, onComposition: setComposing, available: canInput,
            busy: !!action || !!state?.sending, canSend: unsupportedCommand ? canInput && !composing && !action && !state?.sending : working ? canQueue : !!canSend, canInsert,
            submit: async (mode) => {
              if (unsupportedCommand) return submitUnknownCommand()
              await (working ? sendDuringTurn(mode === 'immediate' ? 'insert' : mode) : submit())
            },
            images: draft.images.map((image) => ({
              name: image.name, preview: image.preview,
              remove: () => setDraft((current) => ({
                ...current, text: removePlaceholder(current.text, image.name), images: current.images.filter((item) => item !== image),
              })),
            })),
            pickImages: pickImages && (() => pickImages()), onFiles, uploading,
            commandNotice: unsupportedCommand && rejectedCommand === message && !state?.skillsLoading && !blocked && !state?.notice &&
              <Note message={t('请在终端中输入命令。')} actionLabel={t('转到终端')} onAction={onTerminal} />,
          }}
          toolbar={<>
            <AccessModePicker terminal mode={state?.permissionMode} supported={!!state?.canCyclePermission}
              fullAccessAvailable={state?.fullAccessAvailable} fullAccessRestart={state?.fullAccessRestart} disabled={!canCommand}
              onChange={setPermissionMode} />
            <ModelPicker key={revisionScope} targetId={targetId} agent="claude" terminal={{
              model: state?.model, launchModel: state?.launchModel, modelIds: !!state?.modelIds, effort: state?.effort,
              effortPicker: !!state?.effortPicker, commandPicker: !!state?.commandPicker,
              fastMode: state?.fastMode, fastModeCommand: state?.fastModeCommand,
              // 运行中仍可打开弹层查看当前设置，说明本轮结束后才能切换，避免按钮无反应。
              disabled: modelDisabled, unavailable: !canInput || !!state?.picker,
              lockedReason: working ? t('Claude 正在运行，本轮结束后可切换模型与思考强度。')
                : action || state?.sending ? t('正在发送…') : modelDisabled ? t('请到终端检查提示或未发送的输入。') : undefined,
              send: submit,
              setOption: async (setting) => {
                const current = controller.current
                if (!current || !state?.model || !canCommand || document.hidden || actionPending.current) return
                setActionError(null)
                await current.setModelOption(state.model, setting)
              },
            }} />
          </>}
          trailing={visible && state?.tokenUsage !== undefined && (
              <ContextUsage agent="claude" terminal={state} tokenUsage={state.tokenUsage} compact={{
                busy: working && state.panel?.kind === 'compact',
                blockedReason: compactAction.blocked,
                willQueue: compactAction.willQueue,
                onCompact: () => void compactConversation(),
              }} />
          )} />} />
  )
}
