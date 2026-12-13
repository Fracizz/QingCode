import { t, terminalPanelOptions, type TerminalChatState } from '@qn/codex-client'
import { Check, SquareTerminal } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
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

function PanelChoices({ panel, disabled, onChoose }: {
  panel: NonNullable<TerminalChatState['panel']>
  disabled: boolean
  onChoose: (index: number, panelText: string) => void
}) {
  const options = terminalPanelOptions(panel)
  if (!options.length) return null
  return <div className="qn-terminal-panel-choices" role="group" aria-label={panel.kind === 'permission' ? t('审批选项') : t('回答选项')}>
    {options.map((option) => (
      <button key={option.index} type="button" disabled={disabled} aria-current={option.selected || undefined}
        className={option.index === 1 ? 'qn-button' : 'qn-button-subtle'} onClick={() => onChoose(option.index, panel.text)}>
        {option.selected && <Check size={14} aria-hidden />}<span>{option.index}. {option.label}</span>
      </button>
    ))}
  </div>
}

/** 两端共享的瞬时内容，不写入会话历史，也不参与搜索。 */
export function TerminalLive({ state, onTerminal, onChoose, children }: {
  state: TerminalChatState | null
  onTerminal: () => void
  /** 与主聊审批卡片一致：用户点选面板选项，由控制器核对后写入同一终端。未提供时只能前往终端。 */
  onChoose?: (index: number, panelText: string) => void
  children?: ReactNode
}) {
  const [hidden, setHidden] = useState(false)
  if (!state) return null
  const { preview, panel } = state
  if (panel) {
    const action = panel.kind === 'permission' ? t('在终端审批')
      : panel.kind === 'question' ? t('在终端回答') : t('前往终端')
    const title = panel.kind === 'mode' ? t('权限设置')
      : panel.kind === 'permission' ? t('等待审批') : panel.kind === 'question' ? t('等待回答')
      : panel.kind === 'usage' ? t('额度用量') : panel.kind === 'context' ? t('上下文占用') : t('对话压缩')
    return <section className="qn-terminal-live qn-terminal-live-panel" aria-label={title}>
      <div className="qn-terminal-live-title">
        <strong>{title}</strong>
        <button type="button" onClick={onTerminal}><SquareTerminal size={15} aria-hidden />{action}</button>
      </div>
      <div className="qn-terminal-panel-body">{panel.text}</div>
      {onChoose && <PanelChoices panel={panel} disabled={state.sending} onChoose={onChoose} />}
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
      // 发送中由记录末尾的消息占位和加载标记表示，这里不再重复。
      : delivery === 'submitted' ? t('已提交，正在核对内容') : undefined
  return message ? <p role="status" className="qn-terminal-delivery">
    {delivery === 'verified' && <Check size={14} aria-hidden />}{message}
  </p> : null
}
