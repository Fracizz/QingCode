import {
  initialUserInputDraft,
  pickUserInputOption,
  t,
  translateMessage,
  typeUserInputOther,
  userInputAnswers,
  userInputComplete,
  type ApprovalView,
  type UserInputDraft,
  type UserInputQuestion,
} from '@qn/codex-client'
import { Check } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { useQuestionDraft, type QuestionDraftKey } from './questionDraft'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ChatAnswerField, ChatQuestionOption, ChatRequestButton, ChatRequestCard } from './ChatRequestCard'
import { MarkdownTable, MarkdownTaskCheckbox } from './MarkdownElements'
import { twoColumnOptions } from './userInputLayout'

const OPTION_PREVIEW_COMPONENTS: Components = {
  table: MarkdownTable,
  input: MarkdownTaskCheckbox,
  pre: ({ children }) => <pre className="qn-pre qn-scroll">{children}</pre>,
}

function savedDrafts(questions: readonly UserInputQuestion[], answers: Record<string, string> = {}): Record<string, UserInputDraft> {
  return Object.fromEntries(questions.flatMap(({ id, options }) => {
    const answer = answers[id]
    if (!answer) return []
    return [[id, options.some(({ label }) => label === answer) ? { picked: [answer], other: '' } : { picked: [], other: answer }]]
  }))
}

const originalText = (text: string) => text

/**
 * 两端共用，回答 Agent 的提问（含 Claude 的 AskUserQuestion、pi 扩展对话框与 MCP 表单）。
 * 固定面板高度有限，多个问题分页显示，一次只看一题；"跳过"或"拒绝"提交空答案。
 */
export function UserInputCard({ approval, submitting = false, offline = false, onSubmit, savedAnswers, mobile, draftKey, embedded, displayText = originalText }: {
  approval: Pick<ApprovalView, 'title' | 'questions' | 'intro' | 'skipLabel'>
  submitting?: boolean
  offline?: boolean
  mobile?: boolean
  draftKey?: QuestionDraftKey
  embedded?: boolean
  displayText?: (text: string) => string
  onSubmit: (answers: Record<string, string[]>) => void
  /** 已提交但未送出的答案，本窗口没有草稿时用来回填。 */
  savedAnswers?: Record<string, string>
}) {
  const questions = approval.questions ?? []
  const [{ drafts, step }, save] = useQuestionDraft<{ drafts: Record<string, UserInputDraft>; step: number }>(
    questions.some((q) => q.isSecret) ? undefined : draftKey, { drafts: savedDrafts(questions, savedAnswers), step: 0 })
  const answers = userInputAnswers(questions, drafts)
  const complete = userInputComplete(questions, answers)
  const disabled = submitting || offline
  const setStep = (next: number) => save({ drafts, step: next })
  const index = Math.max(0, Math.min(step, questions.length - 1))
  const paged = questions.length > 1
  const showNext = index < questions.length - 1
  const tabs = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const row = tabs.current
    if (!row) return
    const fields = row.closest('.qn-question-fields')
    if (fields) fields.scrollTop = 0
    const body = row.closest('[data-question-body]')
    if (body) body.scrollTop = 0
    const tab = row.children[index] as HTMLElement | undefined
    if (tab) row.scrollLeft += tab.getBoundingClientRect().left - row.getBoundingClientRect().left - (row.clientWidth - tab.offsetWidth) / 2
  }, [index])

  const update = (question: UserInputQuestion, change: (draft: UserInputDraft) => UserInputDraft) =>
    save({ step, drafts: { ...drafts, [question.id]: change(drafts[question.id] ?? initialUserInputDraft(question)) } })

  const content = (
    <>
      <div className="qn-question-fields qn-scroll">
        {approval.intro && (
          <p className="mb-2 max-h-20 overflow-auto whitespace-pre-wrap break-words text-xs text-qn-muted">{approval.intro}</p>
        )}
        {paged && (
          <div ref={tabs} className="mb-2 flex gap-1.5 overflow-x-auto" role="tablist">
            {questions.map((question, position) => (
              <button key={question.id} type="button" role="tab" aria-selected={position === index}
                className={mobile ? `qn-chip shrink-0${position === index ? ' qn-chip-active' : ''}`
                  : `inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-ui-sm ${position === index ? 'bg-qn-accent/15 text-qn-accent' : 'text-qn-muted hover:bg-qn-hover'}`} onClick={() => setStep(position)}>
                {answers[question.id]?.length ? <Check size={12} strokeWidth={2.75} className="shrink-0 text-qn-ok" aria-label={t('已回答')} /> : null}
                <span className="max-w-32 truncate">{(question.isSecret ? question.header : displayText(question.header)) || t('第 {index} 题', { index: position + 1 })}</span>
              </button>
            ))}
          </div>
        )}
        <div>
          {questions.slice(index, index + 1).map((question) => {
            const draft = drafts[question.id] ?? initialUserInputDraft(question)
            const display = question.isSecret ? originalText : displayText
            const prompt = display(question.question)
            const options = question.options.map((option) => ({ ...option,
              description: display(option.description),
              text: (question.localizedOptions ? translateMessage(option.label) : display(option.label)) + (option.recommended ? t('（推荐）') : '') }))
            return (
              <fieldset key={question.id} className="min-w-0" disabled={mobile ? submitting : disabled}>
                <legend className={`mb-2 whitespace-pre-wrap break-words ${mobile ? 'text-sm' : 'text-ui-md'}`}>
                  {!paged && question.header && <span className="mr-2 text-xs text-qn-muted">{display(question.header)}</span>}
                  {prompt}
                  {/* 标记不折行：宁可整体换到下一行，也不拆成「可多 / 选」。 */}
                  {question.multiSelect && <span className="ml-1 whitespace-nowrap text-xs text-qn-muted">{t('（可多选）')}</span>}
                  {question.optional && <span className="ml-1 whitespace-nowrap text-xs text-qn-muted">{t('（选填）')}</span>}
                </legend>
                {question.options.length > 0 && (
                  <div className={!mobile || question.options.some((option) => option.preview) || !twoColumnOptions(options.map((option) => ({ ...option, label: option.text })))
                    ? 'flex flex-col gap-1.5' : 'grid grid-cols-2 gap-1.5'}
                    role={question.multiSelect ? 'group' : 'radiogroup'}>
                    {options.map((option) => {
                      const selected = draft.picked.includes(option.label)
                      return (
                        <div key={option.label}>
                          <ChatQuestionOption mobile={mobile} role={question.multiSelect ? 'checkbox' : 'radio'}
                            selected={selected} label={option.text} description={option.description}
                            onClick={() => update(question, (value) => pickUserInputOption(question, value, option.label))} />
                          {option.preview && (
                            <details className="qn-details px-2 py-1.5 text-xs">
                              <summary aria-label={t('预览选项 {option}', { option: option.text })} className="text-qn-muted">{t('预览')}</summary>
                              <div className="qn-markdown qn-scroll mt-1.5 max-h-40 overflow-auto wrap-anywhere">
                                <ReactMarkdown remarkPlugins={[remarkGfm]} components={OPTION_PREVIEW_COMPONENTS} skipHtml disallowedElements={['img', 'a']} unwrapDisallowed>
                                  {option.preview}
                                </ReactMarkdown>
                              </div>
                            </details>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
                {question.isOther && question.multiline && (
                  <textarea
                    className={`qn-input qn-answer-field min-h-24 w-full py-2 font-mono${question.options.length > 0 ? ' mt-1.5' : ''}`}
                    value={draft.other}
                    aria-label={prompt}
                    onChange={(event) => update(question, (value) => typeUserInputOther(question, value, event.target.value))}
                  />
                )}
                {question.isOther && !question.multiline && (
                  <ChatAnswerField mobile={mobile} choice={question.options.length > 0}
                    className={question.options.length > 0 ? 'mt-1.5' : undefined}
                    type={question.isSecret ? 'password' : 'text'}
                    value={draft.other}
                    placeholder={question.options.length > 0 ? t('其他（自行输入）') : t('输入你的回答')}
                    aria-label={prompt}
                    enterKeyHint="done"
                    onKeyDown={(event) => {
                      if (!mobile && event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !disabled && !event.repeat) {
                        if (showNext) setStep(index + 1)
                        else if (complete) onSubmit(answers)
                      }
                    }}
                    inputMode={question.inputType ? 'decimal' : undefined}
                    onChange={(event) => update(question, (value) => typeUserInputOther(question, value, event.target.value))}
                  />
                )}
              </fieldset>
            )
          })}
        </div>
      </div>
      <div className={mobile ? 'qn-question-actions mt-3 grid grid-cols-2 gap-2' : 'qn-question-actions mt-3 flex flex-wrap justify-end gap-2'} aria-busy={submitting}>
        <ChatRequestButton mobile={mobile} disabled={disabled} onClick={() => onSubmit({})}>
          {approval.skipLabel ?? t('跳过')}
        </ChatRequestButton>
        {/* 两个主按钮用不同 key：避免同一次点击先翻到末题、又落在提交按钮上。 */}
        {showNext ? (
          <ChatRequestButton mobile={mobile} key="next" variant="primary" className="col-start-2" onClick={() => setStep(index + 1)}>
            {t('下一题')}
          </ChatRequestButton>
        ) : (
          <ChatRequestButton mobile={mobile} key="submit" variant="primary" className="col-start-2" disabled={disabled || !complete} onClick={() => onSubmit(answers)}>
            {t('提交回答')}
          </ChatRequestButton>
        )}
      </div>
    </>
  )
  if (embedded) return content
  return <ChatRequestCard mobile={mobile} kind="question" title={translateMessage(approval.title)}
    status={submitting ? t('正在提交') : t('等待回答')} busy={submitting}>
    {content}
  </ChatRequestCard>
}
