import { useQuestionDraft, type QuestionDraftKey } from '../../components/questionDraft'
import { t, type TerminalDecisionView } from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChatAnswerField, ChatApprovalDetail, ChatQuestionOption, ChatRequestButton, ChatRequestCard } from '../../components/ChatRequestCard'
import { Collapse } from '../../components/Collapse'
import { twoColumnOptions } from '../../components/userInputLayout'

type Props = {
  draftKey?: QuestionDraftKey
  decision: TerminalDecisionView
  busy: boolean
  mobile?: boolean
  /** 固定问答面板已有标题和状态，内容直接铺在面板里。 */
  embedded?: boolean
  onRespond: (value: string) => void
  onTerminal: () => void
}

/** 终端里的文件改动带行号和增删标记，例如「12 -旧内容」。只给这些行加底色，文字保持终端原样。 */
const DIFF_LINE = /^\s*\d+ ([+-])/

function PermissionDetail({ text }: { text: string }) {
  const lines = text.split('\n')
  return lines.map((line, index) => {
    const sign = DIFF_LINE.exec(line)?.[1]
    const end = index < lines.length - 1 ? '\n' : ''
    return sign ? <span key={index} className={sign === '+' ? 'bg-qn-ok/15' : 'bg-qn-danger/15'}>{line}{end}</span> : line + end
  })
}

export function TerminalDecision(props: Props) {
  // 新面板不能沿用上次的草稿和按键焦点。
  const key = `${props.decision.revision}:${props.decision.screenSeq}`
  if (props.decision.kind === 'permission' && !props.decision.confirm && props.decision.options.length >= 2) {
    return <NumberedTerminalApproval key={key} {...props} />
  }
  return <DecisionPanel key={key} {...props} />
}

function NumberedTerminalApproval({ decision, busy, mobile, onRespond, onTerminal }: Props) {
  const detailId = useId()
  const choicesId = useId()
  const detail = useRef<HTMLPreElement>(null)
  const [showDetail, setShowDetail] = useState(false)
  const [hasOverflow, setHasOverflow] = useState(false)
  const [showChoices, setShowChoices] = useState(false)
  useLayoutEffect(() => {
    const node = detail.current
    if (!node || showDetail) return
    const measure = () => setHasOverflow(node.scrollHeight > node.clientHeight + 1)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(node)
    return () => observer?.disconnect()
  }, [decision.detail, showDetail])

  const renderOption = (option: TerminalDecisionView['options'][number], variant?: 'primary' | 'danger') =>
    <ChatRequestButton key={option.value} mobile={mobile} variant={variant} disabled={busy}
      onClick={() => onRespond(option.value)}>
      <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
        {option.label}{option.description && <small className="block text-qn-muted">{option.description}</small>}
      </span>
    </ChatRequestButton>
  const extras = decision.options.slice(1, -1)
  return (
    <ChatRequestCard mobile={mobile} kind="approval" title={decision.title} status={busy ? mobile ? t('正在提交') : t('提交中…') : undefined}
      busy={busy} pending compact={mobile} headingAction={hasOverflow && <ChatRequestButton mobile={mobile} variant="ghost"
        aria-expanded={showDetail} aria-controls={detailId} onClick={() => setShowDetail(!showDetail)}>
        {showDetail ? t('收起') : t('详情')}<ChevronDown size={14} className={`transition-transform ${showDetail ? 'rotate-180' : ''}`} aria-hidden />
      </ChatRequestButton>}>
      {decision.detail && (mobile ? <div className="qn-pre qn-compact-approval-body">
        <pre id={detailId} ref={detail} className="qn-scroll qn-compact-approval-detail"
          data-expanded={showDetail}><PermissionDetail text={decision.detail} /></pre>
      </div> : <ChatApprovalDetail><PermissionDetail text={decision.detail} /></ChatApprovalDetail>)}
      <div className={mobile ? 'grid grid-cols-2 gap-1.5' : 'mb-2 flex flex-wrap gap-2'}>
        {renderOption(decision.options[0]!, 'primary')}
        {renderOption(decision.options.at(-1)!, 'danger')}
      </div>
      {/* 手机版没有折叠过渡样式，直接切换。 */}
      {extras.length > 0 && <Collapse id={choicesId} open={showChoices} animate={!mobile}>
        <div className="mt-1.5 grid gap-1.5">{extras.map((option) => renderOption(option))}</div>
      </Collapse>}
      <div className={mobile ? 'qn-compact-approval-footer' : 'mt-2 flex flex-wrap justify-end gap-2'}>
        {extras.length > 0 && <ChatRequestButton mobile={mobile} variant="ghost" className="mr-auto" disabled={busy}
          aria-expanded={showChoices} aria-controls={choicesId} onClick={() => setShowChoices(!showChoices)}>
          {t('其他授权选项')}<ChevronDown size={14} className={`transition-transform ${showChoices ? 'rotate-180' : ''}`} aria-hidden />
        </ChatRequestButton>}
        <ChatRequestButton mobile={mobile} variant="ghost" disabled={busy} onClick={onTerminal}>{t('前往终端')}</ChatRequestButton>
        {decision.cancel && <ChatRequestButton mobile={mobile} variant="ghost" disabled={busy}
          onClick={() => onRespond('cancel')}>{decision.cancel}</ChatRequestButton>}
      </div>
    </ChatRequestCard>
  )
}

function DecisionPanel({ decision, busy, mobile, embedded, onRespond, onTerminal, draftKey }: Props) {
  const [{ text, selected }, update] = useQuestionDraft<{ text: string; selected?: string }>(draftKey, { text: '' })
  const menu = decision.kind === 'menu'
  const question = decision.kind === 'question' || menu
  const textReady = !!text.trim() && text.length <= 256
  const submitText = () => {
    if (textReady && !busy) onRespond('text:' + text.trim())
  }
  const binary = decision.kind === 'permission' && !!decision.confirm
  const approvalActions = !question && !binary
  const optionRole = decision.multi && !decision.custom ? 'checkbox' : binary || decision.singleChoice ? 'radio' : undefined
  const status = busy ? mobile ? t('正在提交') : t('提交中…') : menu ? t('等待选择') : question ? t('等待回答') : t('待审批')
  const repeatedStatus = !busy && (decision.title === status || decision.title === t('等待审批'))
  // 授权范围可能带额外说明，用整行显示，避免和旁边的拒绝按钮等高拉伸。
  const twoColumns = mobile && (approvalActions
    ? !decision.options.some((option) => option.description)
    : twoColumnOptions(decision.options))
  const optionLayout = approvalActions && !mobile ? 'flex flex-wrap gap-2'
    : twoColumns ? 'grid grid-cols-2 gap-2'
    : 'flex flex-col gap-1.5'

  const fields = <>
    {decision.detail && (question
      ? <p className={`mb-2 whitespace-pre-wrap wrap-anywhere ${embedded ? mobile ? 'text-sm' : 'text-ui-md' : 'text-sm'}`}>
        {embedded && decision.title !== t('等待回答') && <span className="mr-2 text-xs text-qn-muted">{decision.title}</span>}
        {decision.detail}{decision.multi && !decision.detail.includes(t('（可多选）')) &&
          <span className="ml-1 whitespace-nowrap text-xs text-qn-muted">{t('（可多选）')}</span>}
      </p>
      : <ChatApprovalDetail mobile={mobile}>{decision.detail}</ChatApprovalDetail>)}
    {decision.options.length > 0 && <div className={`${embedded ? '' : 'mb-2 '}${optionLayout}`} role={optionRole === 'radio' ? 'radiogroup' : optionRole ? 'group' : undefined}>
      {decision.options.map((option, index) => approvalActions
        ? <ChatRequestButton key={option.value} mobile={mobile} disabled={busy}
          variant={decision.kind === 'mode' ? 'default' : index === 0 ? 'primary' : decision.kind !== 'plan' && index === decision.options.length - 1 ? 'danger' : 'default'}
          className={twoColumns && index === 0 && decision.options.length % 2 === 1 ? 'col-span-2' : undefined}
          onClick={() => onRespond(option.value)}>
          <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
            {option.label}{option.description && <small className="block text-qn-muted">{option.description}</small>}
          </span>
        </ChatRequestButton>
        : <ChatQuestionOption key={option.value} mobile={mobile} role={option.other && decision.singleChoice ? undefined : optionRole} custom={option.other} disabled={busy}
          selected={decision.singleChoice ? selected === option.value : binary ? option.selected : option.checked}
          label={option.label} description={option.description}
          onClick={() => decision.singleChoice && !option.other ? update({ text, selected: option.value }) : onRespond(option.value)} />)}
    </div>}
    {decision.custom && <ChatAnswerField mobile={mobile} type="text" className={embedded ? 'w-full' : 'mb-2 w-full'} aria-label={t('输入你的回答')}
      placeholder={t('输入你的回答')} maxLength={256} autoComplete="off" enterKeyHint="done"
      value={text} disabled={busy} onChange={(event) => update({ text: event.target.value, selected })}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) submitText()
      }} />}
    {decision.customText && <div className={embedded ? 'text-sm' : 'mb-2 text-sm'}>
      <div className="text-qn-muted">{t('自定义回答')}</div>
      <p className="whitespace-pre-wrap wrap-anywhere">{decision.customText}</p>
    </div>}
  </>
  const actions = <>
    <ChatRequestButton mobile={mobile} className="mr-auto" disabled={busy}
      onClick={onTerminal}>{t('前往终端')}</ChatRequestButton>
    {decision.backToOptions && <ChatRequestButton mobile={mobile} disabled={busy}
      onClick={() => onRespond('up')}>{t('返回选项')}</ChatRequestButton>}
    {decision.previous && <ChatRequestButton mobile={mobile} disabled={busy}
      onClick={() => onRespond('previous')}>{t('上一题')}</ChatRequestButton>}
    {decision.cancel && <ChatRequestButton mobile={mobile} disabled={busy}
      onClick={() => onRespond('cancel')}>{decision.cancel}</ChatRequestButton>}
    {decision.next && <ChatRequestButton mobile={mobile} variant="primary" disabled={busy}
      onClick={() => onRespond('next')}>{t('下一题')}</ChatRequestButton>}
    {decision.singleChoice && <ChatRequestButton mobile={mobile} variant="primary" disabled={busy || !selected}
      onClick={() => { if (selected) onRespond(selected) }}>{decision.previous ? t('下一题') : t('提交回答')}</ChatRequestButton>}
    {decision.custom && <ChatRequestButton mobile={mobile} variant="primary" disabled={busy || !textReady} onClick={submitText}>
      {decision.multi ? t('加入选择') : t('提交回答')}
    </ChatRequestButton>}
    {decision.confirm && <ChatRequestButton mobile={mobile} variant="primary" disabled={busy}
      onClick={() => onRespond('confirm')}>{decision.confirm}</ChatRequestButton>}
  </>
  if (embedded) return <>
    <div className="qn-question-fields qn-scroll">{fields}</div>
    <div className="qn-question-actions mt-3 flex flex-wrap justify-end gap-2" aria-busy={busy}>{actions}</div>
  </>
  return (
    <ChatRequestCard mobile={mobile} kind={question ? 'question' : 'approval'} title={decision.title}
      status={repeatedStatus ? undefined : status} busy={busy} pending>
      {fields}
      <div className="flex flex-wrap justify-end gap-2">{actions}</div>
    </ChatRequestCard>
  )
}
