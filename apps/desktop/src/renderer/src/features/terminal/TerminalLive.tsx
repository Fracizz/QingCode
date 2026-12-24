import { t, terminalDecisionId, withLiveCountdown, type TerminalChatState } from '@qn/codex-client'
import { SquareTerminal } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { LoadingIcon } from '../../components/LoadingIcon'
import { QuestionContextButton, QuestionPanel, QuestionRecord } from '../../components/QuestionPanel'
import { discardResolvedDrafts, type QuestionDraftKey } from '../../components/questionDraft'
import { TerminalDecision } from './TerminalDecision'
import './terminalLive.css'

/** 首次读取未立即完成时再展示，切走或收到记录后随界面卸载。 */
export function TerminalHistoryLoading() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = () => {
      clearTimeout(timer)
      setShown(false)
      if (!document.hidden) timer = setTimeout(() => setShown(true), 350)
    }
    wait()
    document.addEventListener('visibilitychange', wait)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', wait)
    }
  }, [])
  if (!shown) return null
  return <div className="qn-terminal-history-loading" role="status">
    <LoadingIcon size={14} aria-hidden />{t('正在读取聊天记录…')}
  </div>
}

/** 条件刚成立时为 true，持续超过等待时长后转为 false。用来给马上会到的内容留出时间。 */
export function useBriefly(active: boolean, ms = 1200): boolean {
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => setExpired(true), ms)
    return () => {
      clearTimeout(timer)
      setExpired(false)
    }
  }, [active, ms])
  return active && !expired
}

/** 两端共享的瞬时内容，不写入会话历史，也不参与搜索。 */
export function TerminalLive({ state, onTerminal, onCloseSide, onRespond, mobile, embedded, draftKey, children }: {
  state: TerminalChatState | null
  onCloseSide?: () => void
  onRespond?: (value: string) => void
  onTerminal: () => void
  mobile?: boolean
  embedded?: boolean
  draftKey?: QuestionDraftKey
  children?: ReactNode
}) {
  if (!state) return null
  const { preview, panel } = state
  if (state.decision && onRespond) return <TerminalDecision
    decision={{ ...state.decision, detail: withLiveCountdown(state.decision.detail, panel?.text) }} busy={state.sending} mobile={mobile} embedded={embedded} draftKey={draftKey}
    onTerminal={onTerminal} onRespond={onRespond} />
  if (panel) {
    const action = panel.kind === 'permission' ? t('在终端审批')
      : panel.kind === 'question' ? t('在终端回答') : t('前往终端')
    const title = panel.kind === 'sideQuestion' ? t('临时提问') : panel.kind === 'mode' ? t('权限设置')
      : panel.kind === 'permission' ? t('等待审批') : panel.kind === 'question' ? t('等待回答')
      : panel.kind === 'menu' ? t('等待选择') : panel.kind === 'usage' ? t('额度用量') : panel.kind === 'context' ? t('上下文占用') : t('对话压缩')
    return <section className="qn-terminal-live qn-terminal-live-panel" aria-label={title}>
      <div className="qn-terminal-live-title">
        <strong>{title}</strong>
        {panel.kind === 'sideQuestion' && onCloseSide &&
          <button type="button" disabled={state.sending} onClick={onCloseSide}>{t('关闭临时提问')}</button>}
        <button type="button" onClick={onTerminal}><SquareTerminal size={15} aria-hidden />{action}</button>
      </div>
      <div className="qn-terminal-panel-body">{panel.text}</div>
    </section>
  }
  if (state.blocked || !state.working) return null
  // 正在生成的正文已作为消息显示，不再重复进度。
  if (state.liveReply) return null
  // 长时间思考属正常，只保留运行状态，不提示到终端查看。
  if (!preview || state.items.findLast((item) => item.kind !== 'reasoning')?.kind !== 'user') return children
  // PTY 里是已经排版的可见字符，沿用聊天正文的样式与流式指示，等转录到达再渲染 Markdown。
  return <section aria-label={t('回复预览')}
    className={`qn-markdown qn-streaming whitespace-pre-wrap break-words ${mobile ? 'text-sm'
      : 'font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-prose'}`}>
    <p>{preview}</p>
  </section>
}


// 原生菜单与审批仍在消息区，只有 CLI 已确认的提问可进入固定面板。
export function useTerminalQuestion({ scope, decision, mobile, width, latest, respond, onTerminal, state }: {
  scope: string
  decision: TerminalChatState['decision']
  mobile?: boolean
  width?: string
  latest: () => void
  respond: (value: string) => void
  onTerminal: () => void
  state: TerminalChatState | null
}) {
  const [collapsedAt, collapse] = useState<string>()
  const key = decision?.kind === 'question' ? JSON.stringify([scope, terminalDecisionId(decision)]) : undefined
  useEffect(() => {
    if (key) discardResolvedDrafts(scope, [key])
  }, [scope, key])
  if (!decision || !key) return null
  const collapsed = collapsedAt === key
  const summary = decision.detail || decision.title
  return {
    record: <QuestionRecord text={summary} open={() => collapse(undefined)} />,
    panel: <QuestionPanel mobile={mobile} width={width} title={!state?.sending ? t('等待回答') : mobile ? t('正在提交') : t('提交中…')} summary={summary} collapsed={collapsed}
      toggle={() => collapse(collapsed ? undefined : key)}
      controls={<QuestionContextButton onClick={latest} />}>
      <TerminalLive key={key} embedded draftKey={{ scope, key }} mobile={mobile} state={state} onRespond={respond} onTerminal={onTerminal} />
    </QuestionPanel>,
  }
}
