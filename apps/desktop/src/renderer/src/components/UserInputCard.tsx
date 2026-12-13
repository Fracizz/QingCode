import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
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
import { ChatAnswerField, ChatQuestionOption, ChatRequestButton, ChatRequestCard } from './ChatRequestCard'

type Answers = Record<string, string[]>

/**
 * Agent 向用户提问（含 Claude 的 AskUserQuestion、pi 扩展对话框与 MCP 表单）：
 * 逐题选择或填写，提交后把答案原样交还给对方；"跳过"或"拒绝"表示不回答。
 */
export function UserInputCard({
  approval,
  submitting = false,
  offline = false,
  allowSkip = true,
  onSubmit,
}: {
  approval: Pick<ApprovalView, 'title' | 'questions' | 'intro' | 'skipLabel'>
  submitting?: boolean
  offline?: boolean
  allowSkip?: boolean
  onSubmit: (answers: Answers) => void
}) {
  const questions = approval.questions ?? []
  const [drafts, setDrafts] = useState<Record<string, UserInputDraft>>({})
  const answers: Answers = userInputAnswers(questions, drafts)
  const complete = userInputComplete(questions, answers)
  const disabled = submitting || offline

  const update = (question: UserInputQuestion, change: (draft: UserInputDraft) => UserInputDraft) =>
    setDrafts((current) => ({ ...current, [question.id]: change(current[question.id] ?? initialUserInputDraft(question)) }))
  const pick = (question: UserInputQuestion, label: string) =>
    update(question, (draft) => pickUserInputOption(question, draft, label))
  const type = (question: UserInputQuestion, other: string) =>
    update(question, (draft) => typeUserInputOther(question, draft, other))

  return (
    <ChatRequestCard kind="question" title={approval.title} status={submitting ? t('提交中…') : t('等待回答')} busy={submitting}>
      {approval.intro && (
        <p className="mb-3 max-h-32 overflow-auto whitespace-pre-wrap break-words text-ui-sm text-qn-muted">{approval.intro}</p>
      )}
      <div className="flex flex-col gap-4">
        {questions.map((question) => {
          const draft = drafts[question.id] ?? initialUserInputDraft(question)
          return (
            <fieldset key={question.id} className="min-w-0" disabled={disabled}>
              <legend className="mb-2 whitespace-pre-wrap break-words text-ui-md">
                {question.header && <span className="mr-2 text-ui-sm text-qn-muted">{question.header}</span>}
                {question.question}
                {question.multiSelect && <span className="ml-1 text-ui-sm text-qn-muted">{t('（可多选）')}</span>}
                {question.optional && <span className="ml-1 text-ui-sm text-qn-muted">{t('（选填）')}</span>}
              </legend>
              {question.options.length > 0 && (
                <div className="mb-2 flex flex-col gap-1.5" role={question.multiSelect ? 'group' : 'radiogroup'}>
                  {question.options.map((option) => {
                    const selected = draft.picked.includes(option.label)
                    const label = question.localizedOptions ? translateMessage(option.label) : option.label
                    return (
                      <div key={option.label}>
                        <ChatQuestionOption role={question.multiSelect ? 'checkbox' : 'radio'}
                          selected={selected} label={label} description={option.description}
                          onClick={() => pick(question, option.label)} />
                        {option.preview && (
                          <details className="qn-details px-3 py-1.5 text-ui-sm">
                            <summary aria-label={t('预览选项 {option}', { option: label })} className="text-qn-muted">{t('预览')}</summary>
                            <div className="qn-markdown qn-scroll mt-1.5 max-h-48 overflow-auto wrap-anywhere">
                              <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img', 'a']} unwrapDisallowed>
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
                  className="qn-input qn-answer-field min-h-32 w-full resize-y px-3 py-2 font-mono"
                  value={draft.other}
                  aria-label={question.question}
                  onChange={(event) => type(question, event.target.value)}
                />
              )}
              {question.isOther && !question.multiline && (
                <ChatAnswerField
                  choice={question.options.length > 0}
                  type={question.isSecret ? 'password' : 'text'}
                  inputMode={question.inputType ? 'decimal' : undefined}
                  value={draft.other}
                  placeholder={question.options.length > 0 ? t('其他（自行输入）') : t('输入你的回答')}
                  aria-label={question.question}
                  onChange={(event) => type(question, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && complete && !disabled) onSubmit(answers)
                  }}
                />
              )}
            </fieldset>
          )
        })}
      </div>
      <fieldset className="mt-4 flex flex-wrap justify-end gap-2" disabled={disabled} aria-busy={submitting}>
        {allowSkip && <ChatRequestButton onClick={() => onSubmit({})}>
          {approval.skipLabel ?? t('跳过')}
        </ChatRequestButton>}
        <ChatRequestButton variant="primary" className="disabled:opacity-50" disabled={!complete} onClick={() => onSubmit(answers)}>
          {t('提交回答')}
        </ChatRequestButton>
      </fieldset>
    </ChatRequestCard>
  )
}
