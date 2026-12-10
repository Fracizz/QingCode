import { Check, Circle, MessageCircleQuestion, PenLine, Square } from 'lucide-react'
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
import { Badge } from './ui'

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
    <div className="rounded-lg bg-qn-accent/10 p-3">
      <div className="mb-3 flex items-center gap-2">
        <MessageCircleQuestion size={15} className="text-qn-accent" />
        <span className="text-ui-md font-medium">{approval.title}</span>
        <Badge tone="warn">{submitting ? t('提交中…') : t('等待回答')}</Badge>
      </div>
      {approval.intro && (
        <p className="mb-3 max-h-32 overflow-auto whitespace-pre-wrap break-words text-ui-sm text-qn-muted">{approval.intro}</p>
      )}
      <div className="flex flex-col gap-4">
        {questions.map((question) => {
          const draft = drafts[question.id] ?? initialUserInputDraft(question)
          const Unchecked = question.multiSelect ? Square : Circle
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
                        <button
                          type="button"
                          role={question.multiSelect ? 'checkbox' : 'radio'}
                          aria-checked={selected}
                          onClick={() => pick(question, option.label)}
                          // 整行宽的选项按下缩放会显得"弹一下"，这里关掉按压缩放，只保留底色反馈
                          className="qn-button-subtle flex w-full [--qn-press-scale:1] items-start gap-2 px-3 py-2 text-left aria-checked:bg-qn-nav-selected"
                        >
                          <div className="min-w-0 flex-1 wrap-anywhere">
                            <div className="text-ui-md">{label}</div>
                            {option.description && <div className="mt-0.5 text-ui-sm text-qn-muted">{option.description}</div>}
                          </div>
                          {selected
                            ? <Check size={14} strokeWidth={2.75} className="mt-0.5 shrink-0 text-qn-ok" aria-hidden />
                            : <Unchecked size={14} className="mt-0.5 shrink-0 text-qn-muted" aria-hidden />}
                        </button>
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
                // 外层承担底色与焦点环，内边距、字号和右侧标记列与选项行对齐，读作同一组的最后一行
                <label className="qn-input qn-answer-field flex cursor-text items-center gap-2 px-3 py-2">
                  <input
                    className="min-w-0 flex-1 bg-transparent text-ui-md outline-none placeholder:text-qn-muted"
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
                  {/* 有选项时右侧沿用选项的标记列：未填写显示笔形，已填写显示勾选 */}
                  {question.options.length > 0 && (draft.other.trim()
                    ? <Check size={14} strokeWidth={2.75} className="shrink-0 text-qn-ok" aria-hidden />
                    : <PenLine size={14} className="shrink-0 text-qn-muted" aria-hidden />)}
                </label>
              )}
            </fieldset>
          )
        })}
      </div>
      <fieldset className="mt-4 flex flex-wrap justify-end gap-2" disabled={disabled} aria-busy={submitting}>
        {allowSkip && <button type="button" className="qn-button-subtle" onClick={() => onSubmit({})}>
          {approval.skipLabel ?? t('跳过')}
        </button>}
        <button type="button" className="qn-button disabled:opacity-50" disabled={!complete} onClick={() => onSubmit(answers)}>
          {t('提交回答')}
        </button>
      </fieldset>
    </div>
  )
}
