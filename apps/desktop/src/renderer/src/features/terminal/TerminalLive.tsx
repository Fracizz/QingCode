import { t, type TerminalChatState } from '@qn/codex-client'
import { SquareTerminal } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { LoadingIcon } from '../../components/LoadingIcon'
import { TurnElapsed } from '../../components/TurnElapsed'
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

// 按本端连续等待的时间提示，避免用远端时间戳或历史消息的时间推断卡住。
function WaitingForReply({ onTerminal, startedAtMs, children }: { onTerminal: () => void; startedAtMs?: number; children?: ReactNode }) {
  const [quiet, setQuiet] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setQuiet(true), 60_000)
    return () => clearTimeout(timer)
  }, [])
  if (!quiet) return children
  return <>
    <div className="qn-terminal-live-title">
      <span role="status">{t('已等待 1 分钟，聊天中尚未显示回复')}</span>
      <button type="button" onClick={onTerminal}><SquareTerminal size={15} aria-hidden />{t('前往终端')}</button>
    </div>
    <TurnElapsed startedAtMs={startedAtMs} />
  </>
}

/** 两端共享的瞬时内容，不写入会话历史，也不参与搜索。 */
export function TerminalLive({ state, onTerminal, onCloseSide, onRespond, mobile, startedAtMs, children }: {
  state: TerminalChatState | null
  onCloseSide?: () => void
  onRespond?: (value: string) => void
  onTerminal: () => void
  mobile?: boolean
  /** 本轮开始工作的时刻；进度行没出现的分支由这里补一行用时。 */
  startedAtMs?: number
  children?: ReactNode
}) {
  if (!state) return null
  const { preview, panel } = state
  if (state.decision && onRespond) return <TerminalDecision decision={state.decision} busy={state.sending} mobile={mobile}
    onTerminal={onTerminal} onRespond={onRespond} />
  if (panel) {
    const action = panel.kind === 'permission' ? t('在终端审批')
      : panel.kind === 'question' ? t('在终端回答') : t('前往终端')
    const title = panel.kind === 'sideQuestion' ? t('临时提问') : panel.kind === 'mode' ? t('权限设置')
      : panel.kind === 'permission' ? t('等待审批') : panel.kind === 'question' ? t('等待回答')
      : panel.kind === 'usage' ? t('额度用量') : panel.kind === 'context' ? t('上下文占用') : t('对话压缩')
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
  if (!preview || state.items.findLast((item) => item.kind !== 'reasoning')?.kind !== 'user') {
    const last = state.items.at(-1)
    return last?.kind === 'user' && !state.error && !state.notice
      ? <WaitingForReply key={last.id} onTerminal={onTerminal} startedAtMs={startedAtMs}>{children}</WaitingForReply>
      : children
  }
  // PTY 里是已经排版的可见字符，沿用聊天正文的样式与流式指示，等转录到达再渲染 Markdown。
  return <>
    <section aria-label={t('回复预览')}
      className={`qn-markdown qn-streaming whitespace-pre-wrap break-words ${mobile ? 'text-sm'
        : 'font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,15px)] leading-[1.7] text-qn-prose'}`}>
      <p>{preview}</p>
    </section>
    <TurnElapsed startedAtMs={startedAtMs} />
  </>
}

export function TerminalDeliveryStatus({ state }: { state: TerminalChatState | null }) {
  const delivery = state?.delivery
  const message = delivery === 'queued' ? t('已进入 Claude 队列')
    : delivery === 'accepted' ? t('已提交，暂无法核对正文') : undefined
  return message ? <p role="status" className="qn-terminal-delivery">{message}</p> : null
}
