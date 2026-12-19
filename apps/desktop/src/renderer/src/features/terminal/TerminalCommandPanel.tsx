import { t, type TerminalChatController, type TerminalChatState } from '@qn/codex-client'
import { Check, SlidersHorizontal, TriangleAlert } from 'lucide-react'
import type { RefObject } from 'react'
import { effortLabel, effortTooltip } from '../../lib/models'
import './terminalCommandPanel.css'

/** 只展示当前命令已识别出的选项。不接管键盘焦点，避免输入草稿时误确认。 */
export function TerminalCommandPanel({ state, controller, disabled }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  disabled: boolean
}) {
  const picker = state?.picker
  if (!state || !picker || state.blocked) return null
  const busy = disabled || state.sending
  const choose = (value: string) => {
    if (!busy) void controller.current?.pickCommand(value)
  }
  const heading = picker.kind === 'effort' ? t('调整思考强度')
    : picker.setting === 'model' ? t('切换到模型 {model}？', { model: picker.target })
      : t('将思考强度切换为「{effort}」？', { effort: effortLabel(picker.target) })
  return (
    <section className="qn-command-panel" aria-label={heading} aria-busy={state.sending}>
      <div className="qn-command-heading">
        {picker.kind === 'effort' ? <SlidersHorizontal size={16} aria-hidden /> : <TriangleAlert size={16} aria-hidden />}
        <strong role="status">{heading}</strong>
        <button type="button" disabled={busy} onClick={() => choose('cancel')}>{t('取消')}</button>
      </div>
      {picker.kind === 'effort' ? <>
        <p>{state.effortCommand ? t('选择后立即生效，并作为之后新会话的默认档位。') : t('选择后仅对当前对话生效。')}{picker.levels.includes('max') && t('极高档会显著增加耗时和用量。')}</p>
        <div className="qn-command-levels">
          {picker.levels.map((level) => (
            <button key={level} type="button" disabled={busy} aria-pressed={level === picker.selected}
              data-qn-tip={effortTooltip(level)} onClick={() => choose(level)}>
              {level === picker.selected && <Check size={14} aria-hidden />}
              {effortLabel(level)}
            </button>
          ))}
        </div>
      </> : (
        <div className="qn-command-confirm">
          <p>{t('切换后需要重新读取对话历史，下一次回复会更慢，并消耗更多 token。')}</p>
          <button type="button" disabled={busy} onClick={() => choose('confirm')}>{t('确认切换')}</button>
        </div>
      )}
    </section>
  )
}
