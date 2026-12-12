import { t, type TerminalDecisionView } from '@qn/codex-client'
import { ChevronLeft, ChevronRight, MessageCircleQuestion, ShieldAlert, Square, SquareCheck, SquareTerminal } from 'lucide-react'
import { useId, useState } from 'react'
import './terminalDecision.css'

type Props = {
  decision: TerminalDecisionView
  busy: boolean
  onRespond: (value: string) => void
  onTerminal: () => void
}

function CustomAnswer({ busy, onRespond, multi }: Pick<Props, 'busy' | 'onRespond'> & { multi?: boolean }) {
  const [text, setText] = useState('')
  const disabled = busy || !text.trim() || text.length > 256
  const submit = () => {
    if (!disabled) onRespond('text:' + text.trim())
  }
  return <div className="qn-decision-answer">
    <input type="text" aria-label={t('输入你的回答')} placeholder={t('输入你的回答')} maxLength={256} autoComplete="off"
      value={text} disabled={busy} onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) submit()
      }} />
    <button type="button" disabled={disabled} onClick={submit}>{multi ? t('加入选择') : t('提交回答')}</button>
  </div>
}

/** 只展示当前面板。光标不代表勾选，多选状态由 CLI 回读，审批不预选。 */
export function TerminalDecision({ decision, busy, onRespond, onTerminal }: Props) {
  const titleId = useId()
  const Icon = decision.kind === 'question' ? MessageCircleQuestion : ShieldAlert
  // 新面板不能继承上次的输入和按键焦点，尤其是同一位置的审批按钮。
  return <section key={decision.revision} className="qn-terminal-decision" aria-labelledby={titleId} aria-busy={busy} data-kind={decision.kind}>
    <div className="qn-decision-heading">
      <Icon size={17} aria-hidden />
      <strong id={titleId}>{decision.title}{decision.multi && !decision.detail.includes(t('（可多选）')) && <span>{t('（可多选）')}</span>}</strong>
      {busy && <span role="status">{t('提交中…')}</span>}
    </div>
    {decision.detail && <div className="qn-decision-detail">{decision.detail}</div>}
    {decision.options.map((option) => {
      const Mark = option.checked ? SquareCheck : Square
      const checkbox = decision.multi && !decision.custom
      return <button key={option.value} type="button" className="qn-decision-option" disabled={busy}
        role={checkbox ? 'checkbox' : undefined} aria-checked={checkbox ? !!option.checked : undefined}
        onClick={() => onRespond(option.value)}>
        <span>{option.label}{option.description && <small>{option.description}</small>}</span>
        {checkbox ? <Mark size={17} aria-hidden /> : decision.confirm && option.selected && <ChevronRight size={16} aria-hidden />}
      </button>
    })}
    {decision.custom && <CustomAnswer multi={decision.multi} busy={busy} onRespond={onRespond} />}
    <div className="qn-decision-actions">
      <button type="button" disabled={busy} onClick={onTerminal}><SquareTerminal size={15} aria-hidden />{t('前往终端')}</button>
      {decision.previous && <button type="button" disabled={busy} onClick={() => onRespond('previous')}>
        <ChevronLeft size={15} aria-hidden />{t('上一题')}
      </button>}
      {decision.next && <button type="button" disabled={busy} onClick={() => onRespond('next')}>
        {t('下一题')}<ChevronRight size={15} aria-hidden />
      </button>}
      {decision.cancel && <button type="button" disabled={busy} onClick={() => onRespond('cancel')}>{decision.cancel}</button>}
      {decision.confirm && <button type="button" disabled={busy} onClick={() => onRespond('confirm')}>{decision.confirm}</button>}
    </div>
  </section>
}
