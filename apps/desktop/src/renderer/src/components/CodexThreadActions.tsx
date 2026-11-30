import { Check } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  goalDraftChanges, goalStatusLabel, REVIEW_TARGETS, reviewTarget, reviewTargetInputLabel, t, threadActionError, translateMessage,
  watchThreadGoal, type CodexThreadAction, type GoalChanges, type ReviewTarget, type ThreadActionRpc, type ThreadGoal,
} from '@qn/codex-client'
import { ErrorNote, Modal } from './ui'

export type CodexThreadActionProps = {
  action: CodexThreadAction
  rpc: ThreadActionRpc
  threadId: string
  offline: boolean
  untrusted: boolean
  reviewBlocked: string | null
  onClose: () => void
}

export function CodexThreadActions(props: CodexThreadActionProps) {
  return <Modal title={props.action === 'goal' ? t('对话目标') : t('Codex 代码评审')} onClose={props.onClose} width="max-w-lg">
    {props.action === 'goal' ? <GoalForm {...props} /> : <ReviewForm {...props} />}
  </Modal>
}

function GoalForm({ rpc, threadId, offline, untrusted }: CodexThreadActionProps) {
  const observer = useRef<ReturnType<typeof watchThreadGoal>>(null)
  const [goal, setGoal] = useState<ThreadGoal | null>()
  const [draft, setDraft] = useState<{ objective: string; budget: string }>()
  const [busy, setBusy] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (offline) return
    const service = watchThreadGoal(rpc, threadId, (value) => { setGoal(value); setError(null) },
      (err) => setError(translateMessage(threadActionError(err))))
    observer.current = service
    void service.load()
    return () => { observer.current = null; service.dispose() }
  }, [offline, rpc, threadId])
  const objective = draft?.objective ?? goal?.objective ?? ''
  const budget = draft?.budget ?? (goal?.tokenBudget == null ? '' : String(goal.tokenBudget))
  const changes = goalDraftChanges(objective, budget, goal ?? null)
  const disabled = offline || busy || goal === undefined
  const canResume = goal && ['paused', 'blocked'].includes(goal.status)

  async function update(value: GoalChanges | null) {
    if (disabled || !observer.current) return
    setBusy(true)
    setError(null)
    try {
      await observer.current.update(value)
      if (value === null || value.objective !== undefined || value.tokenBudget !== undefined) setDraft(undefined)
      setConfirmClear(false)
    } catch (err) {
      setError(translateMessage(threadActionError(err)))
    } finally {
      setBusy(false)
    }
  }

  return <form className="space-y-3" onSubmit={(event) => {
    event.preventDefault()
    if (changes && !untrusted && !confirmClear) void update(changes)
  }}>
    {error && <ErrorNote message={error} />}
    {offline && <p className="text-qn-muted">{t('请先连接当前 Agent')}</p>}
    {goal === undefined && !error && !offline && <p role="status" className="text-qn-muted">{t('正在读取对话目标…')}</p>}
    {goal && <p role="status" className="text-qn-muted">{goalStatusLabel(goal.status)} · {t('已用 {count} token', { count: goal.tokensUsed })}</p>}
    <fieldset className="space-y-3" disabled={disabled || untrusted || confirmClear}>
      <label className="block text-ui-md">{t('目标内容')}
        <textarea rows={3} className="qn-input mt-1 w-full py-2" value={objective}
          onChange={(event) => setDraft({ objective: event.target.value, budget })} />
      </label>
      <label className="block text-ui-md">{t('Token 预算（选填）')}
        <input className="qn-input mt-1 w-full" inputMode="numeric" value={budget}
          onChange={(event) => setDraft({ objective, budget: event.target.value })} />
      </label>
    </fieldset>
    {untrusted && <p className="text-qn-muted">{t('项目未信任')}</p>}
    {goal && changes?.objective && !confirmClear && <p className="text-qn-muted">{t('更换目标会重新统计目标用量。')}</p>}
    {confirmClear && <p className="text-qn-muted">{t('清除目标及其用量记录？')}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      {confirmClear ? <>
        <button type="button" className="qn-button-subtle" onClick={() => setConfirmClear(false)} disabled={busy}>{t('取消')}</button>
        <button type="button" className="qn-button" onClick={() => void update(null)} disabled={disabled}>{t('确认清除')}</button>
      </> : <>
        {goal && <button type="button" className="qn-button-subtle" onClick={() => setConfirmClear(true)} disabled={disabled}>{t('清除目标')}</button>}
        {goal?.status === 'active' && <button type="button" className="qn-button-subtle" disabled={disabled}
          onClick={() => void update({ status: 'paused' })}>{t('暂停目标')}</button>}
        {canResume && <button type="button" className="qn-button-subtle" disabled={disabled || untrusted}
          onClick={() => void update({ status: 'active' })}>{t('恢复目标')}</button>}
        <button type="submit" className="qn-button" disabled={disabled || untrusted || !changes}>{t('保存目标')}</button>
      </>}
    </div>
  </form>
}

function ReviewForm({ rpc, threadId, reviewBlocked, onClose }: CodexThreadActionProps) {
  const [type, setType] = useState<ReviewTarget['type']>('uncommittedChanges')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const target = reviewTarget(type, value)

  async function submit() {
    if (busy || !target || reviewBlocked) return
    setBusy(true)
    setError(null)
    try {
      await rpc.request('review/start', { threadId, target })
      onClose()
    } catch (err) {
      setError(translateMessage(threadActionError(err)))
    } finally {
      setBusy(false)
    }
  }

  return <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit() }}>
    <fieldset className="grid grid-cols-2 gap-2" disabled={busy}>
      <legend className="mb-2 text-ui-md">{t('评审范围')}</legend>
      {REVIEW_TARGETS.map(({ type: option, label }) => (
        <button key={option} type="button" aria-pressed={option === type}
          className="qn-button-subtle flex items-center gap-2 text-left aria-pressed:bg-qn-nav-selected"
          onClick={() => { setType(option); setValue('') }}>
          {label}{option === type && <Check size={14} className="shrink-0" aria-hidden />}
        </button>
      ))}
    </fieldset>
    {type !== 'uncommittedChanges' && <label className="block text-ui-md">{reviewTargetInputLabel(type)}
      <textarea rows={type === 'custom' ? 3 : 1} className="qn-input mt-1 w-full py-2" value={value} disabled={busy}
        onChange={(event) => setValue(event.target.value)} />
    </label>}
    {error && <ErrorNote message={error} />}
    {reviewBlocked && <p className="text-qn-muted">{reviewBlocked}</p>}
    <div className="flex justify-end gap-2">
      <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
      <button type="submit" className="qn-button" disabled={busy || !target || !!reviewBlocked}>{t('开始评审')}</button>
    </div>
  </form>
}
