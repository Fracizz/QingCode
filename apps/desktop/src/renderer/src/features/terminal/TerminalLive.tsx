import { t, type TerminalChatState } from '@qn/codex-client'
import { Check, SquareTerminal } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { TerminalDecision } from './TerminalDecision'
import './terminalLive.css'

// 按本端连续等待的时间提示，避免用远端时间戳或历史消息的时间推断卡住。
function WaitingForReply({ onTerminal, children }: { onTerminal: () => void; children?: ReactNode }) {
  const [quiet, setQuiet] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setQuiet(true), 60_000)
    return () => clearTimeout(timer)
  }, [])
  if (!quiet) return children
  return <div className="qn-terminal-live-title">
    <span role="status">{t('已等待 1 分钟，聊天中尚未显示回复')}</span>
    <button type="button" onClick={onTerminal}><SquareTerminal size={15} aria-hidden />{t('前往终端')}</button>
  </div>
}

/** 两端共享的瞬时内容，不写入会话历史，也不参与搜索。 */
export function TerminalLive({ state, onTerminal, onCloseSide, onRespond, mobile, children }: {
  state: TerminalChatState | null
  onCloseSide?: () => void
  onRespond?: (value: string) => void
  onTerminal: () => void
  mobile?: boolean
  children?: ReactNode
}) {
  const [hidden, setHidden] = useState(false)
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
  if (!preview) {
    const last = state.items.at(-1)
    return last?.kind === 'user' && !state.error && !state.notice
      ? <WaitingForReply key={last.id} onTerminal={onTerminal}>{children}</WaitingForReply>
      : children
  }
  return <section className="qn-terminal-live" aria-label={t('回复预览')}>
    <div className="qn-terminal-live-title">
      <span>{t('回复预览')}</span>
      <button type="button" aria-expanded={!hidden} onClick={() => setHidden(!hidden)}>
        {hidden ? t('显示预览') : t('收起预览')}
      </button>
    </div>
    {!hidden && <div>{preview}</div>}
  </section>
}

export function TerminalDeliveryStatus({ state }: { state: TerminalChatState | null }) {
  const delivery = state?.delivery
  const message = delivery === 'verified' ? t('已核对发送内容')
    : delivery === 'queued' ? t('已进入 Claude 队列')
    : delivery === 'accepted' ? t('已提交，暂无法核对正文')
      : delivery === 'submitted' ? t('已提交，正在核对内容') : delivery === 'sending' ? t('正在发送…') : undefined
  return message ? <p role="status" className="qn-terminal-delivery">
    {delivery === 'verified' && <Check size={14} aria-hidden />}{message}
  </p> : null
}
