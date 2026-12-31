import {
  asyncQuestionReply, chatQuestions, t, translateMessage, USER_INPUT_METHOD, type ApprovalView, type ItemView, type QuestionGroup, type QueuedAnswer, type ThreadView,
} from '@qn/codex-client'
import { ChevronDown, ChevronLeft, ChevronRight, LocateFixed, MessageCircleQuestion } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { ChatRequestButton } from './ChatRequestCard'
import { discardResolvedDrafts } from './questionDraft'
import { TranslationToggle } from './ReplyTranslation'
import { UserInputCard } from './UserInputCard'
import './questionPanel.css'

type RequestId = ApprovalView['requestId']
type Options = {
  scope: string
  mobile?: boolean
  width?: string
  items: readonly ItemView[]
  approvals: readonly ApprovalView[]
  queue?: readonly QueuedAnswer[]
  /** 移除排队中的旧答案。 */
  withdraw: (id: QueuedAnswer['id']) => void
  asyncEnabled: boolean
  /** 已关闭的异步题。 */
  dismissed: readonly string[]
  dismiss: (ids: string[]) => Promise<void>
  reported: number
  cursor: ThreadView['historyCursor']
  loadEarlier: (beforeApply: () => void) => Promise<void>
  offline: boolean
  sending: boolean
  submitting: (id: RequestId) => boolean
  respond: (id: RequestId, answers: Record<string, string[]>) => void
  /** replaced 是要替换的排队答案。 */
  reply: (text: string, replaced: QueuedAnswer['id'][]) => void
  jump: (id: string) => void
  latest: () => void
}

export function QuestionPanel({ mobile, width, title, summary, collapsed, toggle, controls, children }: {
  mobile?: boolean
  width?: string
  title: string
  summary: string
  collapsed: boolean
  toggle: () => void
  controls?: ReactNode
  children: ReactNode
}) {
  // 手机填写时面板会展开并收起输入框。点按钮先保留焦点，等点击生效后再收键盘，否则布局在手指下移位会丢掉这次点击。
  const keepFocus = (event: MouseEvent<HTMLElement>) => {
    if ((event.target as Element).closest('button')) event.preventDefault()
  }
  const releaseFocus = (event: MouseEvent<HTMLElement>) => {
    const field = document.activeElement
    if ((event.target as Element).closest('button') && field instanceof HTMLElement && event.currentTarget.contains(field)) field.blur()
  }
  return <section data-question-panel="" aria-label={t('待回答')}
    onMouseDown={mobile ? keepFocus : undefined} onClick={mobile ? releaseFocus : undefined}
    className={`flex max-h-[40cqh] min-h-0 w-full flex-col pb-1 ${mobile ? 'px-3 text-sm' : 'px-6 text-ui-sm @max-[28rem]:px-4'}`}>
    {/* 与输入框同宽同底，琥珀色只留给状态图标和文字。 */}
    <div className={`mx-auto flex min-h-0 w-full flex-col overflow-hidden bg-qn-composer forced-colors:border ${width ?? ''} ${
      mobile ? 'rounded-dock shadow-[0_4px_16px_var(--qn-composer-shadow)]' : 'rounded-xl shadow-(--qn-composer-shadow)'}`}>
      <div className="flex shrink-0 items-center gap-2 px-3.5 text-qn-muted">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left" aria-expanded={!collapsed}
          onClick={toggle}>
          <MessageCircleQuestion size={16} className="shrink-0 text-qn-warn" aria-hidden />
          <span className={`truncate font-medium text-qn-warn ${collapsed ? 'max-w-[50%] shrink-0' : 'min-w-0'}`} aria-live="polite">{title}</span>
          {collapsed && <span className="min-w-0 flex-1 truncate text-qn-text">{summary}</span>}
          <ChevronDown size={14} className={`shrink-0 transition-transform ${collapsed ? 'rotate-180' : ''}`} aria-hidden />
        </button>
        {!collapsed && controls}
      </div>
      <div hidden={collapsed} className="qn-scroll min-h-0 overflow-y-auto overscroll-contain px-3.5 pb-3 pt-0.5" data-question-body="">
        {children}
      </div>
    </div>
  </section>
}

export function QuestionContextButton({ onClick }: { onClick: () => void }) {
  return <button type="button" className="shrink-0 py-2 enabled:hover:text-qn-text" aria-label={t('查看上下文')} onClick={onClick}>
    <LocateFixed size={16} className="mx-1 hidden @max-[24rem]:block" aria-hidden />
    <span className="@max-[24rem]:hidden">{t('查看上下文')}</span>
  </button>
}

export function QuestionRecord({ text, open }: { text: string; open: () => void }) {
  return <button type="button" onClick={open}
    className="flex w-full min-w-0 items-center gap-2 rounded-[var(--qn-block-radius,var(--radius-lg))] bg-qn-card px-3 py-2 text-left text-sm text-qn-muted hover:text-qn-text">
    <MessageCircleQuestion size={16} className="shrink-0 text-qn-warn" aria-hidden />
    <span className="shrink-0 text-qn-warn">{t('待回答')}</span>
    <span className="min-w-0 flex-1 truncate">{text}</span>
    <span className="inline-flex shrink-0 items-center gap-0.5 text-qn-text">{t('去回答')}<ChevronRight size={14} aria-hidden /></span>
  </button>
}

// 服务端只返回待答数。分页读到对应请求就停，避免旧状态导致整段历史一次性加载。
function EarlierQuestions({ cursor, loadEarlier, mobile }: Pick<Options, 'cursor' | 'loadEarlier' | 'mobile'>) {
  const [remaining, setRemaining] = useState(3)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!remaining || !cursor) return
    let cancelled = false
    const timer = setTimeout(async () => {
      let applied = false
      try {
        await loadEarlier(() => {
          applied = true
          if (!cancelled) setRemaining(remaining - 1)
        })
      } catch {
        if (!cancelled) setFailed(true)
      }
      if (!cancelled && !applied) setRemaining(0)
    }, 100)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [cursor, remaining, loadEarlier])
  return <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-1 text-sm text-qn-warn" role="status">
    {remaining ? t('正在查找更早的提问…') : failed ? t('加载提问失败') : t('更早的消息中还有待回答的问题')}
    {!remaining && <ChatRequestButton mobile={mobile} onClick={() => { setFailed(false); setRemaining(5) }}>
      {failed ? t('重试') : t('继续查找')}
    </ChatRequestButton>}
  </div>
}

function SkipConfirmation({ mobile, queueing, finish }: { mobile?: boolean; queueing: boolean; finish: (skip: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])
  return <dialog ref={dialog} aria-label={t('跳过未回答的问题？')} onCancel={() => finish(false)}
    className="m-auto max-w-[min(24rem,90vw)] rounded-xl bg-qn-panel p-4 text-sm text-qn-text shadow-lg backdrop:bg-qn-text/20">
    <p>{queueing ? t('将跳过此前未回答的问题，消息会排队等待本轮结束后发送。') : t('发送普通消息会跳过此前未回答的问题。')}</p>
    <div className="mt-4 flex justify-end gap-2">
      <ChatRequestButton mobile={mobile} onClick={() => finish(false)}>{t('先回答')}</ChatRequestButton>
      <ChatRequestButton mobile={mobile} variant="primary" onClick={() => finish(true)}>{t('跳过并发送')}</ChatRequestButton>
    </div>
  </dialog>
}

const noItems: ItemView[] = []

export function useQuestionPanel(options: Options) {
  const { scope, mobile, items, approvals, queue, asyncEnabled, dismissed, dismiss, withdraw, reported, cursor, offline, sending } = options
  const { groups, settling, outstandingIds, tracked } = useMemo(() =>
    chatQuestions(approvals, asyncEnabled ? items : noItems, queue, dismissed), [approvals, items, asyncEnabled, queue, dismissed])
  const missing = asyncEnabled && !!cursor && reported > tracked
  const [keys, settlingKeys] = useMemo(() => [groups, settling].map((list) => list.map((group) => JSON.stringify([
    scope, group.key, group.questions.map((q) => [q.id, q.question]),
  ]))) as [string[], string[]], [scope, groups, settling])
  const version = JSON.stringify([scope, keys])
  const needsConfirmation = outstandingIds.length > 0 || missing
  const [selected, setSelected] = useState<string>()
  const [collapsedAt, collapse] = useState<string>()
  const [originalAt, showOriginal] = useState<string>()
  const collapsed = collapsedAt === version
  const [closing, setClosing] = useState<{ scope: string; ids: string[]; afterSend: boolean; failed?: true }>()
  // 先确认再调用原发送函数，取消或切换会话时不触碰编辑器草稿。
  const [confirmation, setConfirmation] = useState<{ queueing: boolean; resolve: (ids: string[] | null) => void }>()
  const unanswered = (entry: QuestionGroup) => entry.request ? !options.submitting(entry.request.requestId)
    : !entry.submitting && !entry.retained
  const chosen = keys.indexOf(selected ?? '')
  // 未指定时先答没答过的题，退回的答案不抢占面板。
  const index = chosen >= 0 ? chosen : Math.max(0, groups.findIndex(unanswered))
  const group = groups[index]
  const currentKey = keys[index]!
  useEffect(() => {
    // 已受理的回答仍可能被退回，草稿留到回显后再清。
    if (!offline && !missing && !sending) discardResolvedDrafts(scope, [...keys, ...settlingKeys])
  }, [scope, keys, settlingKeys, offline, missing, sending])
  useLayoutEffect(() => {
    setConfirmation(undefined)
  }, [version, offline, needsConfirmation])
  useLayoutEffect(() => () => confirmation?.resolve(null), [confirmation])

  const close = useCallback(async (ids: string[], action: 'skip' | 'send', retained?: QueuedAnswer['id'][]) => {
    const attempt = { scope, ids, afterSend: action === 'send' }
    setClosing(attempt)
    try {
      await dismiss(ids)
      retained?.forEach((id) => withdraw(id))
      setClosing((current) => current === attempt ? undefined : current)
    } catch {
      setClosing((current) => current === attempt ? { ...attempt, failed: true } : current)
    }
  }, [scope, dismiss, withdraw])

  const guard = useCallback(async (send: () => Promise<boolean>, queueing = false) => {
    if (!needsConfirmation) return send()
    if (confirmation) return false
    const ids = await new Promise<string[] | null>((resolve) => setConfirmation({ resolve, queueing }))
    if (!ids || !(await send())) return false
    // 排队或引导成功后可能很久才有回显。只关闭本次确认的未答题，关闭失败也不能重发消息。
    if (ids.length) void close(ids, 'send')
    return true
  }, [needsConfirmation, confirmation, close])

  function open(target: QuestionGroup) {
    setSelected(keys[groups.indexOf(target)])
    collapse(undefined)
  }
  const record = (target: QuestionGroup | undefined) => target
    ? <QuestionRecord key={target.key} text={target.questions[0]!.question} open={() => open(target)} /> : null
  const request = group?.request
  const translation = request?.questionTranslation ?? group?.questionTranslation
  const original = originalAt === currentKey
  const translatedTexts = useMemo(() => new Map(translation), [translation])
  const displayText = (text: string) => original ? text : translatedTexts.get(text) ?? text
  const closingState = !request && closing?.scope === scope && group?.questions.some(({ id }) => closing.ids.includes(id)) ? closing : undefined
  const busy = request ? options.submitting(request.requestId) : group?.submitting || (!!closingState && !closingState.failed)
  const total = groups.reduce((sum, entry) => sum + entry.questions.length, 0)
  const status = group?.retained ? t('回答已保留')
    : busy ? mobile ? t('正在提交') : t('提交中…')
      : collapsed ? total > 1 ? t('{count} 项待回答', { count: total }) : t('待回答')
        : !request ? t('待回答 · 可继续工作')
          // MCP 表单用来源作标题，其余请求的通用标题与状态重复。
          : request.method === USER_INPUT_METHOD ? t('等待回答') : translateMessage(request.title)
  const adjacent = (delta: number) => open(groups[(index + delta + groups.length) % groups.length]!)
  const panel = <>
    {missing && !offline && <EarlierQuestions key={scope} cursor={cursor} loadEarlier={options.loadEarlier} mobile={mobile} />}
    {group && <QuestionPanel key={currentKey} mobile={mobile} width={options.width}
      title={status}
      summary={group.questions[0]!.isSecret ? group.questions[0]!.question : displayText(group.questions[0]!.question)}
      collapsed={collapsed} toggle={() => collapse(collapsed ? undefined : version)}
      controls={<>
        {groups.length > 1 && <div className="flex items-center">
          <button className="px-1.5 py-2" type="button" aria-label={t('上一组问题')} onClick={() => adjacent(-1)}><ChevronLeft size={16} /></button>
          {index + 1}/{groups.length}
          <button className="px-1.5 py-2" type="button" aria-label={t('下一组问题')} onClick={() => adjacent(1)}><ChevronRight size={16} /></button>
        </div>}
        {!!translation?.length && <TranslationToggle original={original} mobile={mobile}
          toggle={() => showOriginal(original ? undefined : currentKey)} />}
        <QuestionContextButton onClick={() => group.itemId ? options.jump(group.itemId) : options.latest()} />
      </>}>
      <UserInputCard draftKey={{ scope, key: currentKey }} embedded mobile={mobile}
        approval={request ?? { title: t('Agent 需要你的回答'), questions: group.questions }} displayText={displayText}
        submitting={busy} offline={offline || (!request && sending)} savedAnswers={group.retained?.answers}
        onSubmit={(answers) => {
          const reply = request ? '' : asyncQuestionReply(group.questions, answers)
          if (!request && !reply) return void close(group.questions.map(({ id }) => id), 'skip', group.retained?.queueIds)
          // 提交后转到下一组未答的题。固定选择，避免这组退回时打断正在填写的题。
          const next = [...groups.slice(index + 1), ...groups.slice(0, index)].find(unanswered)
          setSelected(next ? keys[groups.indexOf(next)] : currentKey)
          if (request) return options.respond(request.requestId, answers)
          options.reply(reply, group.retained?.queueIds ?? [])
        }} />
      {closingState?.failed && <p role="alert" className="mt-2 text-right text-xs text-qn-danger">
        {closingState.afterSend ? t('消息已提交，未能关闭提问。可点「跳过」重试，无需重新发送。')
          : t('未能关闭提问，请检查连接，或更新目标服务后重试。')}
      </p>}
    </QuestionPanel>}
    {confirmation && <SkipConfirmation mobile={mobile} queueing={confirmation.queueing} finish={(skip) => {
      confirmation.resolve(skip ? outstandingIds : null)
      setConfirmation(undefined)
      if (!skip) {
        const target = groups.find((entry) => !entry.request && unanswered(entry))
        if (target) open(target)
      }
    }} />}
  </>
  return {
    panel,
    record: (id: string) => record(groups.find((g) => g.itemId === id)),
    request: (id: RequestId) => record(groups.find((g) => g.request?.requestId === id)),
    guard,
  }
}
