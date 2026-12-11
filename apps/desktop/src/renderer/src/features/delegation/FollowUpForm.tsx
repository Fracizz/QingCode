// 给已结束的执行方会话追加一句要求：托盘和看板共用。
import { useState } from 'react'
import { t } from '@qn/codex-client'
import { Spinner } from '../../components/ui'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useDelegation } from './delegationStore'

export function FollowUpForm({ taskId, onDone, className }: { taskId: string; onDone: () => void; className?: string }) {
  const send = useDelegation((state) => state.send)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await send(taskId, text.trim())
      setText('')
      onDone()
    } catch (reason) {
      setError(friendlyError(reason, t('追问失败')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={className}>
      <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <input className="qn-input min-w-0 flex-1 text-ui-sm" autoFocus value={text} maxLength={32000} disabled={busy}
          aria-label={t('告诉执行方还要改什么')} placeholder={t('告诉执行方还要改什么')}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.preventDefault()
            onDone()
          }} />
        <button type="submit" className="qn-button px-2.5 py-1 text-ui-sm" disabled={!text.trim() || busy}>
          {busy ? <Spinner /> : t('发送')}
        </button>
      </form>
      {error && <p role="alert" className={cn('pt-1 text-ui-sm text-qn-danger')}>{error}</p>}
    </div>
  )
}
